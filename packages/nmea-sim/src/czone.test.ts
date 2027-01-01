import { FromPgn } from "@canboat/canboatjs";
import { describe, expect, it } from "vitest";
import {
  CZONE_SEED, CZoneSwitching, defaultConfig, DeviceBus, parseCZoneConfig, parseYdwgLine, type BusConfig, type CZoneMode,
} from "./index.js";

const BIMINI = 0x10; // Nav Lights, channel 13, in Bimini's captured slot
const DECK = 0x11; // Cockpit, channel 14, in Deck's captured slot

// Only the circuits in captured slots, so the status bytes match the captures exactly.
const CAPTURED = parseCZoneConfig({
  ...CZONE_SEED, circuits: CZONE_SEED.circuits.filter(c => ["0x10", "0x11"].includes(c.circuitId)),
});

function lab(mode: CZoneMode = "standard", czoneConfig = CAPTURED) {
  const logs: string[] = [];
  const saved: BusConfig[] = [];
  const config = defaultConfig();
  const czone = new CZoneSwitching({ mode, config: czoneConfig, log: m => logs.push(m) });
  const bus = new DeviceBus(config, c => { saved.push(c); return true; }, 0, { czone, steady: true });
  let now = 0;
  const send = (data: number[], { src = 14, after = 10 } = {}) =>
    bus.receive({ pgn: 65280, src, dst: 255, data, line: "" }, now += after);
  const command = (id: number, ops: number[], { value = 0, sender = 1, src = 14 } = {}) =>
    ops.flatMap(op => send([0x27, 0x99, id, 0x00, value, sender, op, 0x08], { src }));
  const channel = (ch: number) => (saved.at(-1) ?? config).devices.find(d => d.role === "switch")!.values[`ch${ch}`];
  return { bus, config, saved, logs, send, command, channel, advance: (ms: number) => (now += ms) };
}

const hex = (data: number[]) => data.map(b => b.toString(16).padStart(2, "0")).join(" ").toUpperCase();

function status(lines: string[], module: number) {
  const frame = lines.map(l => parseYdwgLine(l)!).find(f => f.pgn === 65284 && f.data[2] === module);
  return frame && hex(frame.data);
}

describe("CZone switching on the switch bank", () => {
  it("rejects a circuit whose own bit is set in the module's other bits", () => {
    const raw = structuredClone(CZONE_SEED);
    raw.modules[0]!.otherBits = "0x10";
    expect(() => parseCZoneConfig(raw)).toThrow(/own bit 4/);
  });

  it("rejects circuits on channels the switch bank doesn't have", () => {
    const config = parseCZoneConfig(CZONE_SEED);
    config.circuits[0]!.channel = 19;
    expect(() => new DeviceBus(defaultConfig(), () => true, 0, { czone: new CZoneSwitching({ mode: "standard", config }) }))
      .toThrow(/channel 19, which the switch bank doesn't have/);
  });

  it("turns a circuit on with F1, 40 and off with F2, 40, saving the channel", () => {
    const { command, channel } = lab();
    expect(command(BIMINI, [0xf1, 0x40])).not.toEqual([]);
    expect(channel(13)).toBe(1);
    expect(command(BIMINI, [0xf2, 0x40])).not.toEqual([]);
    expect(channel(13)).toBe(0);
  });

  it("changes nothing on 27 99 <id> 00 00 <sender> F1 08 until the 40 frame completes it", () => {
    const { send, channel, saved } = lab();
    expect(send([0x27, 0x99, BIMINI, 0x00, 0x00, 0x07, 0xf1, 0x08])).toEqual([]);
    expect(saved).toEqual([]);
    expect(status(send([0x27, 0x99, BIMINI, 0x00, 0x00, 0x07, 0x40, 0x08]), 0x1a)).toBe("27 99 1A 1F 5C 2A 00 00");
    expect(channel(13)).toBe(1);
  });

  it("matches a sequence by source and sender, and drops it after the timeout", () => {
    const { command, send, advance, channel, logs } = lab();
    command(BIMINI, [0xf1], { sender: 1 });
    command(BIMINI, [0x40], { sender: 2 });
    command(BIMINI, [0x40], { src: 15 });
    expect(channel(13)).toBe(3);
    command(DECK, [0xf1]);
    advance(1000);
    send([0x27, 0x99, DECK, 0x00, 0x00, 0x01, 0x40, 0x08], { after: 0 });
    expect(channel(14)).toBe(3);
    expect(logs).toContainEqual(expect.stringMatching(/Dropped incomplete sequence F1 .* after 1000 ms/));
  });

  it("reports Bimini on and off in module 1A and Deck in module 1C, keeping the other bits", () => {
    const { command } = lab();
    const on = command(BIMINI, [0xf1, 0x40]);
    expect(on.find(l => l.includes("18FF042B"))).toMatch(/18FF042B 27 99 1A 1F 5C 2A 00 00$/);
    const decoded = new FromPgn({ returnNulls: false, useCamel: true, resolveEnums: false, format: -1 })
      .parseString(on.find(l => l.includes("18FF042B"))!) as unknown as { fields: Record<string, number> };
    expect(decoded.fields).toMatchObject({ dipswitch: 0x1a, type: 0x1f, bitmap: 0x2a5c });
    expect(status(command(BIMINI, [0xf2, 0x40]), 0x1a)).toBe("27 99 1A 1F 4C 2A 00 00");
    expect(status(command(DECK, [0xf1, 0x40]), 0x1c)).toBe("27 99 1C 1F B2 44 00 00");
    expect(status(command(DECK, [0xf2, 0x40]), 0x1c)).toBe("27 99 1C 1F B2 04 00 00");
  });

  const ignored: Array<[string, RegExp, (l: ReturnType<typeof lab>) => string[]]> = [
    ["wrong signature", /signature/, l => [0xf1, 0x40].flatMap(op => l.send([0x27, 0x98, BIMINI, 0, 0, 1, op, 8]))],
    ["wrong length", /expected 8 bytes/, l => [0xf1, 0x40].flatMap(op => l.send([0x27, 0x99, BIMINI, 0, 0, 1, op]))],
    ["last byte not 08", /last byte/, l => [0xf1, 0x40].flatMap(op => l.send([0x27, 0x99, BIMINI, 0, 0, 1, op, 9]))],
    ["unknown circuit ID", /unknown circuit ID/, l => l.command(0x7e, [0xf1, 0x40])],
    ["unknown operation", /unknown operation 99/, l => l.command(BIMINI, [0x99, 0x40])],
    ["wrong sequence order", /wrong sequence order: 40/, l => l.command(BIMINI, [0x40, 0xf1])],
    ["value above 100", /value 101/, l => l.command(BIMINI, [0xf1, 0x40], { value: 101 })],
    ["dimmer operations (out of scope)", /unknown operation F5/, l => l.command(BIMINI, [0xf5, 0x95, 0x43])],
  ];
  it.each(ignored)("ignores and logs %s without changing state", (_name, reason, act) => {
    const l = lab();
    expect(act(l)).toEqual([]);
    expect(l.saved).toEqual([]);
    expect(l.logs).toContainEqual(expect.stringMatching(reason));
    expect(l.logs[0]).toMatch(/recorded as a violation\. Expected for CZone testing/);
  });

  it("standard mode applies 127502 to CZone channels and reports both 65284 and 127501", () => {
    const { bus, channel } = lab("standard");
    const lines = bus.command(0, { 13: 1 });
    expect(channel(13)).toBe(1);
    expect(status(lines, 0x1a)).toBe("27 99 1A 1F 5C 2A 00 00");
    const bank = lines.map(l => parseYdwgLine(l)!).find(f => f.pgn === 127501)!;
    expect((bank.data[4]! >> 0) & 3).toBe(1); // channel 13
  });

  it("proprietary mode ignores 127502 for CZone channels and leaves them out of 127501", () => {
    const { bus, channel, logs, command } = lab("proprietary");
    const lines = bus.command(0, { 1: 0, 13: 1 });
    expect(channel(13)).toBe(3);
    expect(channel(1)).toBe(0);
    expect(logs).toContainEqual(expect.stringMatching(/Ignored 127502 .* proprietary mode/));
    const bank = lines.map(l => parseYdwgLine(l)!).find(f => f.pgn === 127501)!;
    expect(bank.data[4]! & 0x0f).toBe(0x0f); // channels 13 and 14 unavailable
    expect(command(BIMINI, [0xf1, 0x40]).map(l => parseYdwgLine(l)!.pgn)).toEqual([65284]);
  });

  it("treats a channel edited in the manager as a keypad press: status with no command frame", () => {
    const { bus, config } = lab("proprietary");
    const next = structuredClone(config);
    next.devices.find(d => d.role === "switch")!.values.ch14 = 1;
    expect(status(bus.configure(next, 100), 0x1c)).toBe("27 99 1C 1F B2 44 00 00");
  });

  it("sends status for every module once per period and stays silent with everything powered off", () => {
    const { bus } = lab("standard");
    const at = (now: number) => bus.tick(now).map(l => parseYdwgLine(l)!).filter(f => f.pgn === 65284).map(f => hex(f.data));
    expect(at(0)).toEqual(["27 99 1A 1F 4C 2A 00 00", "27 99 1C 1F B2 04 00 00"]);
    expect(at(500)).toEqual([]);
    expect(at(1000)).toHaveLength(2);
    const off = lab("standard");
    off.bus.configure({ devices: off.config.devices.map(d => ({ ...d, online: false })) }, 0);
    expect(off.bus.tick(0)).toEqual([]);
  });

  // Conn's mock boat puts its circuits on outputs 15 and 16, which the COI otherwise reports unavailable.
  const ON_15_AND_16 = parseCZoneConfig({
    ...CZONE_SEED,
    circuits: CZONE_SEED.circuits.filter(c => ["0x10", "0x11"].includes(c.circuitId))
      .map((c, i) => ({ ...c, channel: 15 + i })),
  });
  const bankFields = (lines: string[]) => {
    const parser = new FromPgn({ returnNulls: false, useCamel: true, resolveEnums: true, format: -1 });
    const line = lines.find(l => parseYdwgLine(l)!.pgn === 127501)!;
    return (parser.parseString(line) as unknown as { fields: Record<string, string> }).fields;
  };

  it("reports an output with a CZone circuit as off or on, never unavailable", () => {
    const { bus, command, channel, saved } = lab("standard", ON_15_AND_16);
    expect(bankFields(bus.tick(0))).toMatchObject({ indicator15: "Off", indicator16: "Off" });
    expect(bankFields(bus.tick(2000))).not.toHaveProperty("indicator13");
    expect(command(BIMINI, [0xf2, 0x40])).toEqual([]); // already off
    expect(saved).toEqual([]);
    expect(bankFields(command(BIMINI, [0xf1, 0x40]))).toMatchObject({ indicator15: "On", indicator16: "Off" });
    expect(channel(15)).toBe(1);
  });

  it("sends only its own 65284 for the bank, not the fixed one the COI otherwise replays", () => {
    const sent = (bus: DeviceBus) => Array.from({ length: 10 }, (_, i) => bus.tick(i * 1000)).flat()
      .map(l => parseYdwgLine(l)!).filter(f => f.pgn === 65284).map(f => hex(f.data));
    const fixed = "27 99 01 1C 01 48 00 00";
    expect(sent(new DeviceBus(defaultConfig(), () => true, 0))).toContain(fixed);
    for (const mode of ["standard", "proprietary"] as const) {
      const lines = sent(lab(mode).bus);
      expect(lines).toHaveLength(20);
      expect(lines).not.toContain(fixed);
    }
  });

  describe("130060 circuit labels", () => {
    const labels = (lines: string[]) => {
      const parser = new FromPgn({ returnNulls: false, useCamel: true, resolveEnums: false, format: -1 });
      return lines.filter(l => parseYdwgLine(l)!.pgn === 130060)
        .map(l => (parser.parseString(l) as { fields: Record<string, unknown> } | undefined)?.fields)
        .filter(Boolean);
    };

    const SEED_LABELS = [
      [1, "Cabin Battery"], [2, "Anchor Light"], [3, "Stereo"], [4, "Aquarium"], [5, "Cabin"],
      [7, "Bilge Pump"], [10, "Chartplotter"], [13, "Nav Lights"], [14, "Cockpit"],
    ] as const;

    it("names each built-in circuit's 127501 indicator once per label period", () => {
      const { bus } = lab("standard", parseCZoneConfig(CZONE_SEED));
      expect(labels(bus.tick(0))).toEqual(SEED_LABELS.map(([channel, label]) => ({
        hardwareChannelId: channel, pgn: 127501, dataSourceInstanceFieldNumber: 1, dataSourceInstanceValue: 0,
        parameterFieldNumber: channel + 1, label,
      })));
      expect(labels(bus.tick(1000))).toEqual([]);
      expect(labels(bus.tick(5000))).toHaveLength(SEED_LABELS.length);
    });

    it("answers a request for 130060 to the switch bank or to everyone", () => {
      const { bus, config } = lab("standard");
      const src = config.devices.find(d => d.role === "switch" && d.instance === 0)!.src;
      expect(labels(bus.discover(130060, src)).map(f => f!.label)).toEqual(["Nav Lights", "Cockpit"]);
      expect(labels(bus.discover(130060, 255))).toHaveLength(2);
      expect(bus.discover(130060, (src + 1) & 0xff)).toEqual([]);
    });

    it("keeps every built-in circuit off the captured bits of the other circuits", () => {
      const seed = parseCZoneConfig(CZONE_SEED);
      const { bus } = lab("standard", seed);
      const all = Object.fromEntries(seed.circuits.map(c => [c.channel, 1]));
      const on = bus.command(0, all).map(l => parseYdwgLine(l)!).filter(f => f.pgn === 65284);
      const bits = (module: number) => {
        const d = on.find(f => f.data[2] === module)!.data;
        return (d[4]! | (d[5]! << 8) | (d[6]! << 16) | (d[7]! << 24)) >>> 0;
      };
      expect(bits(0x1a)).toBe((0x2a4c | 0b1_1011_0011) >>> 0);
      expect(bits(0x1c)).toBe((0x04b2 | 0b101 | (1 << 14)) >>> 0);
    });

    it("prefers a channel label saved in the simulator over the CZone circuit name", () => {
      const { bus, config } = lab("standard");
      const next = structuredClone(config);
      next.devices.find(d => d.role === "switch")!.channelLabels = { ch13: "Running Lights", ch1: "House" };
      expect(labels(bus.configure(next, 0)).map(f => f!.label)).toEqual(["House", "Running Lights", "Cockpit"]);
    });

    it("in proprietary mode, labels only saved names of channels still in 127501", () => {
      const { bus, config } = lab("proprietary");
      const next = structuredClone(config);
      next.devices.find(d => d.role === "switch")!.channelLabels = { ch13: "Running Lights", ch1: "House" };
      bus.configure(next, 0);
      expect(labels(bus.discover(130060, 255)).map(f => f!.label)).toEqual(["House"]);
    });

    it("labels nothing in proprietary mode, where CZone channels aren't in 127501", () => {
      const { bus } = lab("proprietary");
      expect(labels(bus.tick(0))).toEqual([]);
      expect(bus.discover(130060, 255)).toEqual([]);
    });

    it("defaults the label period for older configs and rejects names over 64 characters", () => {
      const raw = structuredClone(CZONE_SEED) as Record<string, any>;
      delete raw.labelPeriodMs;
      expect(parseCZoneConfig(raw).labelPeriodMs).toBe(5000);
      raw.circuits[0].name = "x".repeat(65);
      expect(() => parseCZoneConfig(raw)).toThrow(/longer than 64/);
    });
  });
});
