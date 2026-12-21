import { FromPgn } from "@canboat/canboatjs";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultConfig, DeviceBus, parseYdwgLine, profiles, validateConfig } from "./index.js";

const library = dirname(createRequire(import.meta.url).resolve("@privatecay/device-library"));

function charger(slug: string) {
  const template = profiles[`victron-energy-${slug}`]!.template;
  const file = join(library, "manufacturers", "victron-energy", slug, "test-data.json");
  const { values, payloads } = JSON.parse(readFileSync(file, "utf8"));
  return { device: { ...template, values }, payloads };
}

describe("Victron GX charger monitoring", () => {
  it.each([
    ["smartsolar-mppt-100-30", ["Battery", "Solar cell"]],
    ["orion-xs-12-12-50", ["Battery", "Convertor"]],
    ["smart-ip43-12-30-3-120-240v", []],
  ] as const)("encodes %s as separate, synchronized data instances", (slug, types) => {
    const { device, payloads } = charger(slug);
    const config = { devices: [device], scenario: "normal" };
    const bus = new DeviceBus(config, () => true, 0);
    const parser = new FromPgn({ returnNulls: false, useCamel: false, resolveEnums: true, format: -1 });
    const lines = bus.tick(0);
    const frames = lines.map(line => parseYdwgLine(line)!);
    const data = frames.filter(f => f.pgn === 127508);
    const details = frames.filter(f => f.pgn === 127506);
    expect(frames.every(f => f.src === device.src && f.prio === 6)).toBe(true);
    expect(data.map(f => Buffer.from(f.data).toString("hex"))).toEqual(payloads[127508]);
    expect(details).toHaveLength(types.length * 2);
    types.forEach((_, i) => {
      const first = details[2 * i]!.data;
      const second = details[2 * i + 1]!.data;
      expect(first.slice(0, 2)).toEqual([i << 5, 11]);
      expect(second[0]).toBe((i << 5) | 1);
      expect(Buffer.from([...first.slice(2), ...second.slice(1, 6)]).toString("hex")).toBe(payloads[127506][i]);
    });
    const messages = lines.map(line => parser.parseString(line)).filter(Boolean);
    expect(messages.filter(m => m!.pgn === 127506).map(m => m!.fields)).toEqual(
      types.map((type, Instance) => ({ SID: 0, Instance, "DC Type": type })));
    expect(messages.filter(m => m!.pgn === 127508).map(m => m!.fields)).toEqual(
      profiles[device.role]!.dcChannels!.map(({ voltage, current }, Instance) => ({
        SID: 0, Instance, Voltage: device.values[voltage], Current: device.values[current],
      })));
    expect(bus.tick(1499)).toEqual([]);
    expect(bus.tick(1500).map(line => parser.parseString(line)).filter(Boolean).map(m => m!.fields.SID))
      .toEqual(messages.map(() => 1));
    bus.configure({ ...config, scenario: "bus-silent" }, 3000);
    expect(bus.tick(3000)).toEqual([]);
    bus.configure({ ...config, devices: [{ ...device, online: false }] }, 4500);
    expect(bus.tick(4500)).toEqual([]);
  });

  it("reserves each DC channel, including offline channels and the upper instance boundary", () => {
    const { device } = charger("smartsolar-mppt-100-30");
    const shunt = { ...profiles.battery!.template, instance: 1 };
    const config = { devices: [{ ...device, online: false }, shunt], scenario: "normal" };
    expect(() => validateConfig(config)).toThrow("Duplicate battery instance 1");
    shunt.instance = 2;
    validateConfig(config);
    const last = { ...device, instance: 251 };
    const bus = new DeviceBus({ ...config, devices: [last] }, () => true, 0);
    expect(bus.tick(0).map(line => parseYdwgLine(line)!).filter(f => f.pgn === 127508).map(f => f.data[0]))
      .toEqual([251, 252]);
    expect(() => validateConfig({ ...config, devices: [{ ...last, instance: 252 }] })).toThrow("0–252");
    expect(defaultConfig().devices.some(d => profiles[d.role]!.dcChannels)).toBe(false);
  });

  it("enforces the shared IP43 limit on saved data and fluctuating samples", () => {
    const { device } = charger("smart-ip43-12-30-3-120-240v");
    const config = { devices: [device], scenario: "fluctuating" };
    const bus = new DeviceBus(config, () => true, 0);
    for (let ms = 0; ms < 60_000; ms += 1500) {
      const frames = bus.tick(ms).map(line => parseYdwgLine(line)!);
      expect(frames).toHaveLength(3);
      expect(frames.reduce((sum, f) => sum + Buffer.from(f.data).readInt16LE(3), 0)).toBeLessThanOrEqual(300);
    }
    const excess = { ...device, values: { ...device.values, current3: 8.1 } };
    expect(() => validateConfig({ ...config, devices: [excess] })).toThrow("30 A");
  });
});
