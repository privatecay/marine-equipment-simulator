import { FromPgn } from "@canboat/canboatjs";
import { describe, expect, it } from "vitest";
import {
  CZONE_SEED, CZoneSwitching, defaultConfig, DeviceBus, parseCZoneConfig, parseYdwgLine, type BusConfig, type CZoneMode,
} from "./index.js";

const BIMINI = 0x10; // channel 13
const DECK = 0x11; // channel 14

function lab(mode: CZoneMode = "standard", scenario = "normal") {
  const logs: string[] = [];
  const saved: BusConfig[] = [];
  const config = { ...defaultConfig(), scenario };
  const czone = new CZoneSwitching({ mode, log: m => logs.push(m) });
  const bus = new DeviceBus(config, c => { saved.push(c); return true; }, 0, czone);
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
    config.circuits[0]!.channel = 15;
    expect(() => new DeviceBus(defaultConfig(), () => true, 0, new CZoneSwitching({ mode: "standard", config })))
      .toThrow(/channel 15; the switch bank has 14/);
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
    expect(channel(13)).toBe(0);
    command(DECK, [0xf1]);
    advance(1000);
    send([0x27, 0x99, DECK, 0x00, 0x00, 0x01, 0x40, 0x08], { after: 0 });
    expect(channel(14)).toBe(0);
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
    expect(channel(13)).toBe(0);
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

  it("sends status for every module once per period and stays silent on a silent bus", () => {
    const { bus } = lab("standard");
    const at = (now: number) => bus.tick(now).map(l => parseYdwgLine(l)!).filter(f => f.pgn === 65284).map(f => hex(f.data));
    expect(at(0)).toEqual(["27 99 1A 1F 4C 2A 00 00", "27 99 1C 1F B2 04 00 00"]);
    expect(at(500)).toEqual([]);
    expect(at(1000)).toHaveLength(2);
    expect(lab("standard", "bus-silent").bus.tick(0)).toEqual([]);
  });
});
