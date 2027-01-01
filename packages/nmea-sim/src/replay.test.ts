import { FromPgn } from "@canboat/canboatjs";
import { catalog } from "@privatecay/marine-equipment-library";
import { describe, expect, it } from "vitest";
import {
  defaultConfig, DeviceBus, deviceNodes, ENGINE_GATEWAY, isFastPacket, parseYdwgLine, PGN_NAMES, profiles, validateConfig,
  type Device,
} from "./index.js";

const replay = Object.keys(profiles).filter(role => profiles[role]!.nodes);
const devices = new Map(Object.values(catalog.manufacturers).flatMap(make => Object.values(make))
  .map(device => [device.profile, device]));
const device = (role: string, changes: Partial<Device> = {}): Device =>
  ({ ...structuredClone(profiles[role]!.template), ...changes });
const COMMANDS = [59392, 59904, 65280, 65281, 126208, 126720, 127502, 130846, 130847, 130850, 130851];

interface Message { src: number; pgn: number; prio: number; data: number[]; fields?: Record<string, any>; transport: boolean }

/** Reads RAW lines as a client would: canboat assembles fast packets, and BAM is joined here first. */
function reader() {
  // mixedFormat: a reassembled payload must not switch canboat out of frame-by-frame parsing.
  const parser = new FromPgn({ returnNulls: false, useCamel: true, resolveEnums: true, format: -1, mixedFormat: true } as any);
  const transports = new Map<number, { pgn: number; size: number; data: number[] }>();
  const packets = new Map<string, number[]>();
  return (lines: string[]) => lines.flatMap((line): Message[] => {
    const { pgn, src, prio, dst, data } = parseYdwgLine(line)!;
    expect(dst).toBe(255);
    if (pgn === 60416) {
      expect(data[0]).toBe(32);
      expect(data[3]).toBe(Math.ceil((data[1]! | (data[2]! << 8)) / 7));
      transports.set(src, { pgn: data[5]! | (data[6]! << 8) | (data[7]! << 16), size: data[1]! | (data[2]! << 8), data: [] });
      return [];
    }
    if (pgn === 60160) {
      const transport = transports.get(src)!;
      expect(data[0]).toBe(transport.data.length / 7 + 1);
      transport.data.push(...data.slice(1));
      if (transport.data.length < transport.size) return [];
      transports.delete(src);
      const bytes = transport.data.slice(0, transport.size);
      const decoded = parser.parseString(`2027-01-01T00:00:00.000Z,${prio},${transport.pgn},${src},255,${bytes.length},` +
        bytes.map(b => b.toString(16).padStart(2, "0")).join(",")) as any;
      expect(decoded?.pgn).toBe(transport.pgn);
      return [{ src, pgn: transport.pgn, prio, data: bytes, fields: decoded.fields, transport: true }];
    }
    const decoded = parser.parseString(line) as any;
    const fast = isFastPacket(pgn, data.length);
    const key = `${src}:${pgn}`;
    if (!fast) {
      // canboat 3.20.0 has no BEP definition for 65302; its bytes are checked against the library instead.
      if (pgn !== 65302) expect(decoded?.pgn, line).toBe(pgn);
      return [{ src, pgn, prio, data, fields: decoded?.fields, transport: false }];
    }
    const index = data[0]! & 31;
    const payload = index ? packets.get(key)! : [];
    payload.push(...data.slice(index ? 1 : 2));
    packets.set(key, payload);
    if (!decoded) return [];
    expect(decoded.pgn, line).toBe(pgn);
    return [{ src, pgn, prio, data: payload, fields: decoded.fields, transport: false }];
  });
}

function run(bus: DeviceBus, duration: number, step = 10) {
  const read = reader();
  const messages: Array<Message & { time: number }> = [];
  for (let time = 0; time <= duration; time += step) {
    for (const message of read(bus.tick(time))) messages.push({ ...message, time });
  }
  return messages;
}

describe("message replay", () => {
  it("covers the observed library devices", () => {
    expect(replay.sort()).toEqual(["fusion-ms-ra770", "multisensor", "simrad-nac-2", "simrad-nsx-3012uw",
      "simrad-precision-9", "switch", ENGINE_GATEWAY].sort());
  });

  it.each(replay)("%s sends its library PGNs from every node at the observed periods", role => {
    const { nodes, template } = profiles[role]!;
    const messages = run(new DeviceBus({ devices: [template] }, () => true, 0), 60000);
    expect([...new Set(messages.map(m => m.pgn))].sort((a, b) => a - b)).toEqual(devices.get(role)!.simulatedPGNs);
    nodes!.forEach((node, i) => {
      const sent = messages.filter(m => m.src === template.src + i);
      for (const pgn of new Set(node.messages.map(m => m.pgn))) {
        const variants = node.messages.filter(m => m.pgn === pgn);
        const received = sent.filter(m => m.pgn === pgn);
        expect(received.length, `${node.modelId} ${pgn}`)
          .toBe(variants.reduce((sum, m) => sum + Math.floor(60000 / m.periodMs) + 1, 0));
        expect(received.every(m => m.prio === variants[0]!.priority), `${pgn} priority`).toBe(true);
        expect(received.every(m => m.transport === (variants[0]!.transport === "bam")), `${pgn} transport`).toBe(true);
        for (const variant of variants.filter(m => m.data)) {
          const bytes = Array.from(Buffer.from(variant.data!, "hex"));
          expect(received.some(m => bytes.every((b, n) => m.data[n] === b)), `${pgn} literal`).toBe(true);
        }
      }
      expect(new Set(sent.map(m => m.pgn))).toEqual(new Set(node.messages.map(m => m.pgn)));
    });
    expect(messages.some(m => COMMANDS.includes(m.pgn))).toBe(false);
    expect(new Set(messages.map(m => m.src)).size).toBe(nodes!.length);
  });

  it("keeps 50 ms spacing, slows every message with a longer device period and never speeds up", () => {
    const compass = device("simrad-precision-9");
    const times = (periodMs: number, pgn: number) => run(new DeviceBus({ devices: [{ ...compass, periodMs }] }, () => true, 0), 1000)
      .filter(m => m.pgn === pgn).map(m => m.time);
    expect(times(1000, 127250)).toEqual(Array.from({ length: 21 }, (_, i) => i * 50));
    expect(times(2000, 127250)).toEqual(Array.from({ length: 11 }, (_, i) => i * 100));
    expect(times(2000, 127257)).toEqual([0, 200, 400, 600, 800, 1000]);
    expect(times(100, 127250)).toHaveLength(21);
  });

  it("holds the observed rates when the timer is late", () => {
    const compass = device("simrad-precision-9");
    const sent = run(new DeviceBus({ devices: [compass] }, () => true, 0), 11000, 11).filter(m => m.pgn === 127250);
    expect(sent.length).toBeGreaterThan(218);
    expect(sent.length).toBeLessThanOrEqual(221);
  });

  it("claims one address and identity per node, and answers requests for each", () => {
    const plotter = device("simrad-nsx-3012uw", { label: "Helm" });
    const bus = new DeviceBus({ devices: [plotter] }, () => true, 0);
    const addresses = [0, 1, 2, 3].map(i => plotter.src + i);
    const claims = reader()(bus.discover(60928, 255));
    expect(claims.map(m => m.src)).toEqual(addresses);
    expect(claims.map(m => m.fields!.uniqueNumber)).toEqual([0, 1, 2, 3].map(i => plotter.uniqueNumber + i));
    expect(claims.map(m => m.fields!.deviceFunction)).toEqual([135, 145, 190, 130]);
    const products = reader()(bus.discover(126996, 255));
    expect(products.map(m => [m.src, m.fields!.modelId.trim(), m.fields!.softwareVersionCode.trim(), m.fields!.productCode]))
      .toEqual(profiles["simrad-nsx-3012uw"]!.nodes!.map((node, i) => [addresses[i], node.modelId, node.softwareVersion, 25695]));
    const information = reader()(bus.discover(126998, addresses[2]!));
    expect(information.map(m => [m.src, m.fields!.installationDescription1])).toEqual([[addresses[2], "Helm"]]);
    expect(bus.discover(60928, addresses[3]! + 1)).toEqual([]);
    expect(reader()(bus.discover(126996, addresses[3]!)).map(m => m.fields!.modelId.trim())).toEqual(["NSX-12UW MFD"]);

    // Adding a device announces all of its addresses, and an edited Model ID renames the first.
    const empty = new DeviceBus({ devices: [] }, () => true, 0);
    const added = reader()(empty.configure({ devices: [{ ...plotter, modelId: "Helm MFD" }] }, 0));
    expect(added.map(m => m.src)).toEqual(addresses);
    expect(deviceNodes({ ...plotter, modelId: "Helm MFD" }).map(n => n.modelId))
      .toEqual(["Helm MFD", "NSX-12UW iGPS", "NSX-12UW Navigator", "NSX-12UW MFD"]);
  });

  it("switches the COI bank on 127502 and reports the new 127501 state at once", () => {
    const first = device("switch");
    const second = device("switch", { instance: 1, src: 44, uniqueNumber: 7, serialCode: "COI-2" });
    const saved: Device[][] = [];
    const bus = new DeviceBus({ devices: [first, second] }, config => (saved.push(config.devices), true), 0, { steady: true });
    const [status, ...rest] = reader()(bus.command(1, { 2: 0, 17: 1, 19: 1 }, 100));
    expect(rest).toEqual([]);
    expect(status).toMatchObject({ src: second.src, pgn: 127501 });
    expect(status!.fields).toMatchObject({ instance: 1, indicator2: "Off", indicator4: "On", indicator17: "On" });
    // Outputs 13–16 are unavailable, as the real unit reports them.
    for (const channel of [13, 14, 15, 16]) expect(status!.fields![`indicator${channel}`]).toBeUndefined();
    expect(Buffer.from(status!.data).readUInt32LE(4) & 0xff).toBe(0xff);
    expect(saved[0]![1]!.values).toMatchObject({ ch2: 0, ch17: 1 });
    expect(saved[0]![0]).toEqual(first);
    const later = run(bus, 2000).find(m => m.src === second.src && m.pgn === 127501)!;
    expect(later.fields).toMatchObject({ indicator2: "Off", indicator17: "On" });
    expect(reader()(bus.command(0, { 2: 0 })).map(m => m.src)).toEqual([first.src]);
    expect(bus.command(5, { 2: 1 })).toEqual([]);
  });

  it("ignores 127502 for a bank that only reports", () => {
    const pilot = device("simrad-nac-2", { instance: 1 });
    const bus = new DeviceBus({ devices: [pilot] }, () => { throw new Error("unexpected save"); }, 0);
    expect(bus.command(1, { 1: 0 })).toEqual([]);
  });

  it("fills the instance and readings, fluctuating measurements but not settings", () => {
    const pilot = device("simrad-nac-2", { instance: 3 });
    const compass = device("simrad-precision-9");
    const stereo = device("fusion-ms-ra770", { values: { volume1: 3, volume2: 4, volume3: 5, volume4: 6, mute: 1 } });
    const bus = new DeviceBus({ devices: [pilot, compass, stereo] }, () => true, 0);
    const messages = run(bus, 20000);
    const values = (src: number, pgn: number, field: string) =>
      new Set(messages.filter(m => m.src === src && m.pgn === pgn).map(m => m.fields![field]).filter(v => v !== undefined));
    expect(values(pilot.src, 127501, "instance")).toEqual(new Set([3]));
    expect(values(compass.src, 127250, "heading").size).toBeGreaterThan(10);
    expect(values(pilot.src + 1, 127245, "position").size).toBeGreaterThan(5);
    expect(values(pilot.src, 127237, "rudderLimit")).toEqual(new Set([0.5236]));
    expect(values(pilot.src, 127245, "angleOrder")).toEqual(new Set([0]));
    expect(values(stereo.src, 130820, "zone1")).toEqual(new Set([3]));
    expect(values(stereo.src, 130820, "mute")).toEqual(new Set(["Mute On"]));
    expect(compass.values.heading).toBe(90);
  });

  it("wraps the compass heading through north", () => {
    const compass = device("simrad-precision-9");
    compass.values.heading = 0;
    const headings = run(new DeviceBus({ devices: [compass] }, () => true, 0), 20000)
      .filter(m => m.pgn === 127250).map(m => m.fields!.heading as number);
    expect(headings.some(h => h > 6.2)).toBe(true);
    expect(headings.some(h => h > 0 && h < 0.1)).toBe(true);
  });

  it("keeps the YDEG-04 engine rules", () => {
    const engine = device(ENGINE_GATEWAY);
    engine.values.rpm = 0;
    const messages = run(new DeviceBus({ devices: [engine] }, () => true, 0, { steady: true }), 1000);
    const dynamic = messages.find(m => m.pgn === 127489)!.fields!;
    expect(dynamic).toMatchObject({ fuelRate: 0, temperature: 351.15, engineTorque: 0 });
    expect(dynamic).not.toHaveProperty("oilTemperature");
    expect(dynamic).not.toHaveProperty("engineLoad");
    expect(messages.find(m => m.pgn === 127488)!.fields!.speed).toBe(0);
  });

  it("names every replayed PGN", () => {
    for (const role of replay) for (const { pgn } of profiles[role]!.nodes!.flatMap(n => n.messages)) {
      expect(PGN_NAMES[pgn], `${pgn}`).toBeDefined();
    }
  });
});

describe("address and instance reservation", () => {
  it("reserves every node address and identity", () => {
    const pilot = device("simrad-nac-2", { instance: 1 });
    expect(() => validateConfig({ devices: [pilot, device("battery", { src: pilot.src + 2 })] }))
      .toThrow(`Duplicate address ${pilot.src + 2}`);
    expect(() => validateConfig({
      devices: [pilot, device("battery", { manufacturerCode: pilot.manufacturerCode, uniqueNumber: pilot.uniqueNumber + 2 })],
    })).toThrow("Duplicate identity");
    expect(() => validateConfig({ devices: [{ ...pilot, src: 249 }] })).not.toThrow();
    expect(() => validateConfig({ devices: [{ ...pilot, src: 250 }] })).toThrow("consecutive");
    expect(() => validateConfig({ devices: [{ ...pilot, uniqueNumber: 2097150 }] })).toThrow("consecutive");
  });

  it("gives every library device its own default addresses", () => {
    const onNewBoat = new Set(defaultConfig().devices.map(d => d.role));
    const templates = replay.filter(role => !onNewBoat.has(role)).map(role => profiles[role]!.template);
    const taken = new Set(defaultConfig().devices.map(d => d.src));
    for (const src of templates.flatMap(t => deviceNodes(t).map(n => n.src))) {
      expect(taken.has(src), `${src}`).toBe(false);
      taken.add(src);
    }
  });

  it("keeps bank and sensor instances unique across types", () => {
    const config = defaultConfig();
    for (const role of ["switch", "simrad-nac-2", "multisensor"]) {
      const spare = { src: 120, uniqueNumber: 120, serialCode: "SPARE" };
      expect(() => validateConfig({ devices: [...config.devices, device(role, spare)] }), role).toThrow("instance 0");
      expect(() => validateConfig({ devices: [...config.devices, device(role, { ...spare, instance: 1 })] }), role).not.toThrow();
    }
    expect(() => validateConfig({ devices: [device("switch"), device("simrad-nac-2")] })).toThrow("switch instance 0");
  });

  it("leaves a new boat's instruments as they were", () => {
    expect(defaultConfig().devices.map(d => d.role)).toEqual([
      "switch", "battery", "navigation", "multisensor", "wind", ENGINE_GATEWAY, "tank", "battery", "tank", "tank",
    ]);
    expect(() => validateConfig(defaultConfig())).not.toThrow();
  });
});
