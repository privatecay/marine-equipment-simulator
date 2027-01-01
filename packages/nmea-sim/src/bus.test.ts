import { FromPgn } from "@canboat/canboatjs";
import { catalog, simulations } from "@privatecay/marine-equipment-library";
import { describe, expect, it } from "vitest";
import {
  defaultConfig, DeviceBus, ENGINE_GATEWAY, hasChannelLabels, parseYdwgLine, profiles, splitFactoryInstruments, upgradeConfig, validateConfig,
} from "./index.js";

const decode = (lines: string[]) => lines.map(line => parseYdwgLine(line)!);
// An ISO transport broadcast counts as the PGN its announcement carries.
const carried = (lines: string[]) => new Set(decode(lines).filter(f => f.pgn !== 60160)
  .map(f => f.pgn === 60416 ? f.data[5]! | (f.data[6]! << 8) | (f.data[7]! << 16) : f.pgn));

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
      expect(carried(bus.tick(0)), profile).toEqual(new Set(simulatedPGNs));
    }
  });

  it("sends one YDEG-04 engine instance across its engine and battery voltage messages", () => {
    const engine = structuredClone(profiles[ENGINE_GATEWAY]!.template);
    engine.instance = 1;
    const config = { devices: [engine] };
    const bus = new DeviceBus(config, () => true, 0, { steady: true });
    const parser = new FromPgn({ returnNulls: false, useCamel: false, resolveEnums: true, format: -1 });
    const readings = (ms: number) => bus.tick(ms).map(line => parser.parseString(line)).filter(Boolean);
    const instance = "Dual Engine Starboard";
    expect(readings(0)).toMatchObject([
      { src: 66, pgn: 126993 },
      { src: 66, pgn: 127488, fields: { Instance: instance, Speed: 2450 } },
      { src: 66, pgn: 127489, fields: {
        Instance: instance, "Fuel Rate": 22.5, Temperature: 351.15,
        "Alternator Potential": 14.2, "Engine Torque": 0,
      } },
      { src: 66, pgn: 127508, fields: { Voltage: 14.2 } },
    ]);
    bus.configure({ devices: [{ ...engine, values: { ...engine.values, rpm: 0 } }] }, 1000);
    expect(readings(1000).slice(1, 3)).toMatchObject([
      { fields: { Speed: 0 } },
      { fields: { "Fuel Rate": 0, "Alternator Potential": 14.2 } },
    ]);
    expect(readings(1000 + 500)[0]!.fields).not.toHaveProperty("Oil temperature");
    const live = new DeviceBus(config, () => true, 0);
    live.tick(0);
    live.tick(6000);
    const sample = live.liveReadings[66]!;
    expect(sample.rpm).toBeGreaterThan(2450);
    expect(sample.fuelRate).toBeGreaterThan(22.5);
    expect(sample.coolant).toBeGreaterThan(78);
    expect(Object.keys(sample).sort()).toEqual(["coolant", "fuelRate", "rpm", "voltage"]);
    expect(engine.values.fuelRate).toBe(22.5);
  });

  it("reserves engine instances across legacy ECUs and YDEG-04 gateways", () => {
    const generic = profiles.engine!.template;
    const hyundai = { ...profiles[ENGINE_GATEWAY]!.template, src: 71 };
    const config = { devices: [generic, hyundai] };
    expect(() => validateConfig(config)).toThrow("Duplicate engine instance 0");
    hyundai.instance = 1;
    validateConfig(config);
    hyundai.values = { ...hyundai.values, coolant: 151 };
    expect(() => validateConfig(config)).toThrow("Coolant temperature");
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

  it("swaps a saved gateway's oil temperature and load for coolant, leaving the generic ECU alone", () => {
    const { coolant, ...readings } = profiles[ENGINE_GATEWAY]!.template.values;
    const old = { ...readings, rpm: 1800, oil: 92, load: 40 };
    const gateway = { ...profiles[ENGINE_GATEWAY]!.template, values: old, label: "Port" };
    const ecu = { ...profiles.engine!.template, src: 71, instance: 1 };
    for (const role of [ENGINE_GATEWAY, "s270"]) {
      const upgraded = upgradeConfig({ devices: [{ ...gateway, role }, ecu] });
      validateConfig(upgraded);
      expect(upgraded.devices[0]).toEqual({ ...gateway, values: { ...readings, rpm: 1800, coolant } });
      expect(upgraded.devices[1]).toBe(ecu);
      expect(upgradeConfig(upgraded)).toBe(upgraded);
    }
    expect(Object.keys(ecu.values)).toEqual(["rpm", "oil"]);
  });

  // A Control 1 as earlier builds saved it: sixteen channels, any of them 0–3, and no battery voltage.
  const legacyBank = (values: Record<string, number> = {}) => {
    const { ch17, ch18, voltage, ...template } = profiles.switch!.template.values;
    return {
      ...profiles.switch!.template, modelId: "CZone Control 1", label: "Main panel",
      channelLabels: { ch1: "Bilge Pump", ch13: "Nav Lights", ch14: "Anchor Light", ch15: "Chartplotter", ch16: "NMEA Power" },
      values: { ...template, ch13: 1, ch14: 1, ch15: 0, ch16: 1, ...values },
    };
  };

  it("turns a saved Control 1 into the COI, keeping outputs 13–16 and their names", () => {
    const bank = legacyBank({ ch1: 1, ch2: 2, ch3: 3 });
    const upgraded = upgradeConfig({ devices: [bank] });
    validateConfig(upgraded);
    expect(upgraded.devices[0]).toEqual({
      ...bank, modelId: "C1 (80-911-0120-00)",
      values: { ...bank.values, ch2: 0, ch3: 0, ch17: 0, ch18: 0, voltage: 13.2 },
    });
    expect(upgradeConfig(upgraded)).toBe(upgraded);
    const custom = upgradeConfig({ devices: [{ ...bank, modelId: "Helm panel" }] });
    expect(custom.devices[0]!.modelId).toBe("Helm panel");
  });

  it("reads outputs missing from a 14 channel Control 1 as unavailable", () => {
    const bank = legacyBank();
    delete bank.values.ch15;
    delete bank.values.ch16;
    const upgraded = upgradeConfig({ devices: [bank] });
    validateConfig(upgraded);
    expect(upgraded.devices[0]!.values).toMatchObject({ ch13: 1, ch14: 1, ch15: 3, ch16: 3 });
  });

  it("renames a saved DST810 to the Model ID it reports, unless it was renamed", () => {
    const sensor = { ...profiles.multisensor!.template, modelId: "Airmar DST810" };
    const upgraded = upgradeConfig({ devices: [sensor] });
    validateConfig(upgraded);
    expect(upgraded.devices[0]).toEqual({ ...sensor, modelId: "DST XXX" });
    const custom = { devices: [{ ...sensor, modelId: "Bow sensor" }] };
    expect(upgradeConfig(custom)).toBe(custom);
  });

  it("merges czone-coi and airmar-dst-xxx devices into the profiles they duplicated, beside the originals", () => {
    const { ch13, ch14, ch15, ch16, ...channels } = profiles.switch!.template.values;
    const coi = { ...profiles.switch!.template, role: "czone-coi", src: 81, uniqueNumber: 403081, serialCode: "LAB-81",
      instance: 1, values: channels, channelLabels: { ch17: "Deck wash" } };
    const dst = { ...profiles.multisensor!.template, role: "airmar-dst-xxx", src: 80, uniqueNumber: 403080,
      serialCode: "LAB-80", instance: 1 };
    const original = legacyBank();
    const upgraded = upgradeConfig({ devices: [original, profiles.multisensor!.template, coi, dst] });
    validateConfig(upgraded);
    expect(upgraded.devices.map(d => [d.role, d.src, d.instance])).toEqual([
      ["switch", 43, 0], ["multisensor", 65, 0], ["switch", 81, 1], ["multisensor", 80, 1],
    ]);
    expect(upgraded.devices[2]).toEqual({ ...coi, role: "switch", values: { ...channels, ch13: 3, ch14: 3, ch15: 3, ch16: 3 } });
    expect(upgraded.devices[3]).toEqual({ ...dst, role: "multisensor" });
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
      for (const bank of batch.filter(f => f.pgn === 127501)) switches.add(bank.data.join());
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
    const single = (batch: ReturnType<typeof readings>, pgn: number) => Buffer.from(batch.find(f => f.pgn === pgn)!.data);
    const batch = readings(0);
    expect([...new Set(batch.map(f => f.pgn))]).toEqual([128259, 128267, 128275, 130311, 130316]);
    expect(single(batch, 128267).readUInt32LE(1)).toBe(1234);
    expect(single(batch, 128267).readInt16LE(5)).toBe(0); // offset
    expect(single(batch, 130311).readUInt16LE(2)).toBe(27165);
    expect(single(batch, 130316)[1]).toBe(2); // temperature instance
    expect(single(batch, 128259).readUInt16LE(1)).toBe(422);
    bus.configure({ devices: config.devices.map(d => d === sensor ? { ...d, values: { ...d.values, speed: 0 } } : d) }, 100);
    const anchored = readings(100);
    expect(single(anchored, 128259).readUInt16LE(1)).toBe(0);
    expect(single(anchored, 130311)).toEqual(single(batch, 130311));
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
    expect(first.filter(f => f.pgn === 127508).map(f => f.src).sort()).toEqual([21, 22, 43, 66]);
    // The switch bank, sensor and YDEG-04 replay at their own observed rates, so leave them out of the period checks.
    const replayed = [43, 65, 66];
    const others = (now: number) => decode(bus.tick(now)).filter(f => !replayed.includes(f.src));
    expect(others(249)).toEqual([]);
    expect(others(250)).toMatchObject([{ src: 21, pgn: 127508 }]);
    const remaining = config.devices.filter(d => d !== house).reverse();
    bus.configure({ ...config, devices: remaining }, 500);
    expect(others(500)).toEqual([]);
    const next = decode(bus.tick(1500));
    expect(next.filter(f => f.pgn === 127508 && !replayed.includes(f.src))).toMatchObject([{ src: 22 }]);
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
      expect(new Set(periodic.map(use => use.pgn)), role).toEqual(carried(bus.tick(0)));
      // A reading may be carried by several PGNs or nodes, e.g. position in 129025 and 129029.
      expect([...new Set(periodic.flatMap(use => use.fields))].sort(), role).toEqual(Object.keys(fields).sort());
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
      ({ bank }) => { bank.channelLabels = { ch19: "Spare" }; },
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
