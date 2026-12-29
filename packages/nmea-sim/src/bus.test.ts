import { FromPgn } from "@canboat/canboatjs";
import { catalog, simulations } from "@privatecay/marine-equipment-library";
import { describe, expect, it } from "vitest";
import {
  defaultConfig, DeviceBus, ENGINE_GATEWAY, hasChannelLabels, parseYdwgLine, profiles, splitFactoryInstruments, upgradeConfig, validateConfig,
} from "./index.js";

const decode = (lines: string[]) => lines.map(line => parseYdwgLine(line)!);

describe("virtual devices", () => {
  it("emits the advertised PGNs for every library simulation with valid defaults", () => {
    const models = Object.values(catalog.manufacturers).flatMap(make => Object.values(make));
    const simulated = models.filter(model => model.simulatedPGNs.length);
    const roles = simulated.map(model => model.profile).sort();
    expect(roles).toEqual(Object.keys(simulations).sort());
    expect(roles).toEqual(Object.keys(profiles).filter(role => role !== "environment").sort());
    for (const { profile, simulatedPGNs } of simulated) {
      const device = profiles[profile]!.template;
      const bus = new DeviceBus({ devices: [device] }, () => true, 0);
      expect(new Set(decode(bus.tick(0)).map(frame => frame.pgn)), profile).toEqual(new Set(simulatedPGNs));
    }
  });

  it("sends one YDEG-04 engine instance across rapid and dynamic messages without inventing a battery", () => {
    const engine = structuredClone(profiles[ENGINE_GATEWAY]!.template);
    engine.instance = 1;
    const config = { devices: [engine] };
    const bus = new DeviceBus(config, () => true, 0, { steady: true });
    const parser = new FromPgn({ returnNulls: false, useCamel: false, resolveEnums: true, format: -1 });
    const readings = (ms: number) => bus.tick(ms).map(line => parser.parseString(line)).filter(Boolean);
    const instance = "Dual Engine Starboard";
    expect(readings(0)).toMatchObject([
      { src: 66, pgn: 127488, fields: { Instance: instance, Speed: 2450 } },
      { src: 66, pgn: 127489, fields: {
        Instance: instance, "Fuel Rate": 22.5, "Oil temperature": 365.2,
        "Alternator Potential": 14.2, "Engine Load": 58,
      } },
    ]);
    bus.configure({ devices: [{ ...engine, values: { ...engine.values, rpm: 0 } }] }, 1000);
    expect(readings(1000)).toMatchObject([
      { fields: { Speed: 0 } },
      { fields: { "Fuel Rate": 0, "Engine Load": 0, "Alternator Potential": 14.2 } },
    ]);
    const live = new DeviceBus(config, () => true, 0);
    live.tick(0);
    live.tick(6000);
    const sample = live.liveReadings[66]!;
    expect(sample.rpm).toBeGreaterThan(2450);
    expect(sample.fuelRate).toBeGreaterThan(22.5);
    expect(sample.load).toBeGreaterThan(58);
    expect(engine.values.fuelRate).toBe(22.5);
  });

  it("reserves engine instances across legacy ECUs and YDEG-04 gateways", () => {
    const generic = profiles.engine!.template;
    const hyundai = { ...profiles[ENGINE_GATEWAY]!.template, src: 71 };
    const config = { devices: [generic, hyundai] };
    expect(() => validateConfig(config)).toThrow("Duplicate engine instance 0");
    hyundai.instance = 1;
    validateConfig(config);
    hyundai.values = { ...hyundai.values, load: 101 };
    expect(() => validateConfig(config)).toThrow("Engine load");
  });

  it("moves saved S270 engines to the YDEG-04 gateway that actually sends their data", () => {
    const config = defaultConfig();
    const gateway = config.devices.find(d => d.role === ENGINE_GATEWAY)!;
    const custom = { ...gateway, src: 80, instance: 1, uniqueNumber: 402271, serialCode: "PORT", modelId: "Port engine" };
    Object.assign(gateway, { role: "s270", modelId: "Hyundai SeasAll S270", label: "Starboard" });
    config.devices.push({ ...custom, role: "s270" });
    expect(() => validateConfig(config)).toThrow();
    const upgraded = upgradeConfig(config);
    validateConfig(upgraded);
    expect(upgraded.devices.filter(d => d.src === 66 || d.src === 80)).toEqual([
      { ...gateway, role: ENGINE_GATEWAY, modelId: "YDEG-04" }, custom,
    ]);
    expect(upgradeConfig(upgraded)).toBe(upgraded);
    expect(profiles.s270).toBeUndefined();
  });

  it("adds Control 1 outputs 15 and 16 to banks saved with 14 channels, keeping the others", () => {
    const config = defaultConfig();
    const bank = config.devices.find(d => d.role === "switch")!;
    delete bank.values.ch15;
    delete bank.values.ch16;
    bank.values.ch14 = 1;
    expect(() => validateConfig(config)).toThrow("Invalid readings");
    const upgraded = upgradeConfig(config);
    validateConfig(upgraded);
    expect(upgraded.devices.find(d => d.role === "switch")!.values).toEqual({ ...bank.values, ch15: 0, ch16: 0 });
    expect(upgradeConfig(upgraded)).toBe(upgraded);
  });

  it("drops the retired scenario setting from boats saved with one", () => {
    const config = defaultConfig();
    const old = { ...config, scenario: "bus-silent" };
    expect(() => validateConfig(old)).toThrow("Invalid device list");
    const upgraded = upgradeConfig(old);
    expect(upgraded).toEqual(config);
    validateConfig(upgraded);
  });

  it("varies actual RAW readings around fixed baselines without changing switches or persisting noise", () => {
    const config = defaultConfig();
    const saved = structuredClone(config);
    const bus = new DeviceBus(config, () => { throw new Error("unexpected save"); }, 0);
    const depths = new Set<number>();
    const temperatures = new Set<number>();
    const switches = new Set<string>();
    for (let ms = 0; ms < 120000; ms += 1000) {
      const batch = decode(bus.tick(ms));
      const depth = Buffer.from(batch.find(f => f.pgn === 128267)!.data).readUInt32LE(1) / 100;
      const voltage = Buffer.from(batch.find(f => f.src === 21)!.data).readInt16LE(1) / 100;
      const live = bus.liveReadings;
      expect(depth).toBe(live[65]!.depth);
      expect(voltage).toBe(live[21]!.voltage);
      expect(Math.abs(depth - 4.8)).toBeLessThanOrEqual(0.161);
      expect(Math.abs(voltage - 12.74)).toBeLessThanOrEqual(0.041);
      expect(live[67]).toMatchObject({ fluid: 0, capacity: 380 });
      expect(live[22]!.current).toBe(0);
      depths.add(depth);
      temperatures.add(live[65]!.temperature!);
      switches.add(batch.find(f => f.pgn === 127501)!.data.join());
    }
    expect(depths.size).toBeGreaterThan(10);
    expect(temperatures.size).toBeGreaterThan(1);
    expect(switches.size).toBe(1);
    expect(config).toEqual(saved);
    const steady = decode(new DeviceBus(config, () => true, 0, { steady: true }).tick(120000)).find(f => f.pgn === 128267)!;
    expect(Buffer.from(steady.data).readUInt32LE(1)).toBe(480);
  });

  it("respects device timing, stopped equipment, compass wrap and power changes", () => {
    const config = defaultConfig();
    const nav = config.devices.find(d => d.src === 51)!;
    nav.values.speed = nav.values.course = 0;
    nav.periodMs = 5000;
    const bus = new DeviceBus(config, () => true, 0);
    bus.tick(0);
    const initial = bus.liveReadings[51];
    bus.tick(4000);
    expect(bus.liveReadings[51]).toEqual(initial);
    const courses = [];
    for (let ms = 5000; ms <= 60000; ms += 5000) {
      bus.tick(ms);
      const sample = bus.liveReadings[51]!;
      expect(sample.speed).toBe(0);
      courses.push(sample.course!);
    }
    expect(courses.some(c => c > 358 && c < 360)).toBe(true);
    expect(courses.some(c => c > 0 && c < 2)).toBe(true);
    bus.configure({ ...config, devices: config.devices.map(d => d === nav ? { ...d, online: false } : d) }, 61000);
    expect(bus.liveReadings[51]).toBeUndefined();
    expect(bus.liveReadings[65]).toBeDefined();
  });

  it("sends all DST810 measurements from one address and powers wind independently", () => {
    const config = defaultConfig();
    const sensor = config.devices.find(d => d.role === "multisensor")!;
    sensor.instance = 2;
    sensor.values = { depth: 12.34, temperature: -1.5, speed: 8.2 };
    const bus = new DeviceBus(config, () => true, 0, { steady: true });
    const readings = (now: number) => decode(bus.tick(now)).filter(f => f.src === sensor.src);
    const batch = readings(0);
    expect(batch.map(f => f.pgn)).toEqual([128267, 130312, 128259]);
    expect(batch.map(f => f.data[0])).toEqual([0, 0, 0]);
    expect(Buffer.from(batch[0]!.data).readUInt32LE(1)).toBe(1234);
    expect(batch[1]!.data.slice(1, 3)).toEqual([2, 0]);
    expect(Buffer.from(batch[1]!.data).readUInt16LE(3)).toBe(27165);
    expect(Buffer.from(batch[2]!.data).readUInt16LE(1)).toBe(422);
    bus.configure({ devices: config.devices.map(d => d === sensor ? { ...d, values: { ...d.values, speed: 0 } } : d) }, 100);
    const anchored = readings(100);
    expect(anchored[2]!.data.slice(1, 3)).toEqual([0, 0]);
    expect(anchored[1]!.data.slice(1)).toEqual(batch[1]!.data.slice(1));
    bus.configure(config, 200);
    expect(readings(200)[2]!.data.slice(1)).toEqual(batch[2]!.data.slice(1));
    bus.configure({ ...config, devices: config.devices.map(d => d === sensor ? { ...d, online: false } : d) }, 300);
    const next = decode(bus.tick(1200));
    expect(next.some(f => f.src === sensor.src || f.pgn === 128267)).toBe(false);
    expect(next.some(f => f.pgn === 130306)).toBe(true);
  });

  it("splits a saved factory pair once without changing custom or conflicting racks", () => {
    const pair = structuredClone(profiles.environment!.template);
    pair.values = { depth: 9.6, wind: 8.1, angle: 112 };
    pair.online = false;
    pair.periodMs = 750;
    const old = { devices: [pair] };
    const updated = splitFactoryInstruments(old);
    validateConfig(updated);
    expect(updated.devices).toMatchObject([
      { role: "multisensor", src: 65, online: false, periodMs: 750, values: { depth: 9.6 } },
      { role: "wind", src: 70, online: false, periodMs: 750, values: { wind: 8.1, angle: 112 } },
    ]);
    expect(splitFactoryInstruments(updated)).toBe(updated);
    for (const devices of [[{ ...pair, modelId: "Custom" }], [pair, { ...profiles.battery!.template, src: 70 }]]) {
      const config = { ...old, devices };
      expect(splitFactoryInstruments(config)).toBe(config);
    }
  });

  it("keeps independent rates and sources when a sibling is removed or moved", () => {
    const config = defaultConfig();
    const house = config.devices.find(d => d.src === 21)!;
    house.periodMs = 250;
    const bus = new DeviceBus(config, () => true, 0);
    const first = decode(bus.tick(0));
    expect(first.find(f => f.pgn === 127488)?.src).toBe(66);
    expect(first.filter(f => f.pgn === 127508).map(f => f.src)).toEqual([21, 22]);
    expect(bus.tick(249)).toEqual([]);
    expect(decode(bus.tick(250))).toMatchObject([{ src: 21, pgn: 127508 }]);
    const remaining = config.devices.filter(d => d !== house).reverse();
    bus.configure({ ...config, devices: remaining }, 500);
    expect(bus.tick(500)).toEqual([]);
    const next = decode(bus.tick(1000));
    expect(next.filter(f => f.pgn === 127508)).toMatchObject([{ src: 22 }]);
    expect(next.find(f => f.pgn === 127488)?.src).toBe(66);
    expect(bus.discover(60928, 21)).toEqual([]);
    expect(decode(bus.configure(config, 1100))).toMatchObject([{ pgn: 60928, src: 21 }]);
  });

  it("honors directed discovery and switch confirmations, and goes quiet with everything powered off", () => {
    const config = defaultConfig();
    const bus = new DeviceBus(config, () => true, 0);
    const product = decode(bus.discover(126996, 21));
    expect(product).toHaveLength(20);
    expect(product.every(f => f.src === 21 && f.pgn === 126996)).toBe(true);
    const [confirmation] = decode(bus.command(0, { 1: 0 }));
    expect(confirmation?.pgn).toBe(127501);
    expect(confirmation!.data[1]! & 3).toBe(0);
    expect(bus.command(1, { 1: 0 })).toEqual([]);
    bus.configure({ devices: config.devices.map(d => ({ ...d, online: false })) });
    expect(bus.discover(60928, 255)).toEqual([]);
    expect(bus.command(0, { 1: 1 })).toEqual([]);
    expect(bus.tick()).toEqual([]);
  });

  it("rejects ambiguous device identities and invalid readings", () => {
    for (const patch of [{ src: 21 }, { manufacturerCode: 358, uniqueNumber: 204812 },
      { src: 252 }, { periodMs: 0 }, { role: "constructor" }, { values: {} }]) {
      const config = defaultConfig();
      Object.assign(config.devices[0]!, patch);
      expect(() => validateConfig(config)).toThrow();
    }
  });
});

describe("PGN map", () => {
  it("lists exactly the PGNs each device sends at its period, with every reading in exactly one", () => {
    for (const [role, { template, pgns, fields }] of Object.entries(profiles)) {
      const periodic = pgns.filter(use => use.schedule === "device");
      const bus = new DeviceBus({ devices: [template] }, () => true, 0);
      expect(new Set(periodic.map(use => use.pgn)), role).toEqual(new Set(decode(bus.tick(0)).map(f => f.pgn)));
      expect(periodic.flatMap(use => use.fields).sort(), role).toEqual(Object.keys(fields).sort());
      expect(pgns.filter(use => use.schedule !== "device").map(use => use.pgn), role)
        .toEqual(hasChannelLabels(role) ? [60928, 126996, 126998, 130060] : [60928, 126996, 126998]);
    }
  });

  it("places each charger channel's readings at its own instance", () => {
    const uses = profiles["victron-energy-smartsolar-mppt-100-30"]!.pgns.filter(use => use.schedule === "device");
    expect(uses.map(({ pgn, fields, instanceOffset }) => ({ pgn, fields, instanceOffset }))).toEqual([
      { pgn: 127506, fields: [], instanceOffset: 0 }, { pgn: 127508, fields: ["voltage", "current"], instanceOffset: 0 },
      { pgn: 127506, fields: [], instanceOffset: 1 }, { pgn: 127508, fields: ["pvVoltage", "pvCurrent"], instanceOffset: 1 },
    ]);
  });
});

describe("saved labels", () => {
  const parse = (lines: string[]) => {
    const parser = new FromPgn({ returnNulls: false, useCamel: true, resolveEnums: false, format: -1 });
    return lines.map(line => parser.parseString(line) as { pgn: number; src: number; fields: Record<string, unknown> } | undefined)
      .filter(message => message);
  };
  const labelled = () => {
    const config = defaultConfig();
    const shunt = config.devices.find(d => d.src === 21)!;
    shunt.label = "House bank";
    const bank = config.devices.find(d => d.role === "switch")!;
    bank.channelLabels = { ch2: "Anchor Light", ch7: "Bilge Pump" };
    return { config, shunt, bank };
  };

  it("answers 126998 with the installer label, or empty descriptions when none is saved", () => {
    const { config } = labelled();
    const bus = new DeviceBus(config, () => true, 0);
    expect(parse(bus.discover(126998, 21))).toMatchObject([
      { pgn: 126998, src: 21, fields: { installationDescription1: "House bank" } },
    ]);
    const [other] = parse(bus.discover(126998, 22));
    expect(other?.fields.installationDescription1 ?? "").toBe("");
    expect(parse(bus.discover(126998, 255))).toHaveLength(config.devices.length);
  });

  it("sends each named switch channel as a 130060 label, repeating and on request", () => {
    const { config, bank } = labelled();
    const bus = new DeviceBus(config, () => true, 0);
    const labels = (lines: string[]) => parse(lines).filter(m => m!.pgn === 130060).map(m => m!.fields);
    const expected = [[2, "Anchor Light"], [7, "Bilge Pump"]].map(([channel, label]) => ({
      hardwareChannelId: channel, pgn: 127501, dataSourceInstanceFieldNumber: 1, dataSourceInstanceValue: bank.instance,
      parameterFieldNumber: (channel as number) + 1, label,
    }));
    expect(labels(bus.tick(0))).toEqual(expected);
    expect(labels(bus.tick(1000))).toEqual([]);
    expect(labels(bus.tick(5000))).toEqual(expected);
    expect(labels(bus.discover(130060, bank.src))).toEqual(expected);
    expect(bus.discover(130060, 21)).toEqual([]);
  });

  it("announces edited labels once, without resending unchanged ones", () => {
    const { config } = labelled();
    const bus = new DeviceBus(config, () => true, 0);
    const next = structuredClone(config);
    next.devices.find(d => d.src === 21)!.label = "Start battery";
    next.devices.find(d => d.role === "switch")!.channelLabels!.ch7 = "Bilge";
    const sent = parse(bus.configure(next, 100));
    expect(sent.map(m => m!.pgn).sort()).toEqual([126998, 130060, 130060]);
    expect(sent.find(m => m!.pgn === 126998)!.fields.installationDescription1).toBe("Start battery");
    expect(bus.configure(structuredClone(next), 200)).toEqual([]);
    const cleared = structuredClone(next);
    delete cleared.devices.find(d => d.src === 21)!.label;
    expect(parse(bus.configure(cleared, 300))).toMatchObject([{ pgn: 126998, src: 21 }]);
  });

  it("accepts labels only where the device has them, as trimmed printable ASCII", () => {
    const valid = labelled().config;
    expect(() => validateConfig(valid)).not.toThrow();
    const cases: Array<(c: ReturnType<typeof labelled>) => void> = [
      ({ shunt }) => { shunt.label = ""; },
      ({ shunt }) => { shunt.label = " House"; },
      ({ shunt }) => { shunt.label = "x".repeat(71); },
      ({ shunt }) => { shunt.label = "Café"; },
      ({ shunt }) => { (shunt as Record<string, unknown>).channelLabels = { voltage: "House" }; },
      ({ bank }) => { bank.channelLabels = { ch17: "Spare" }; },
      ({ bank }) => { bank.channelLabels = { ch1: "x".repeat(33) }; },
      ({ bank }) => { (bank as Record<string, unknown>).channelLabels = ["Cabin"]; },
    ];
    for (const change of cases) {
      const setup = labelled();
      change(setup);
      expect(() => validateConfig(setup.config)).toThrow();
    }
  });
});
