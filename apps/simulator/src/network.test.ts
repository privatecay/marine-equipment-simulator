import { describe, expect, it } from "vitest";
import { DeviceBus, defaultConfig, ENGINE_GATEWAY, profiles } from "../../../packages/nmea-sim/dist/index.js";
import { networkDevices, networkMonitor } from "./network.js";

const fieldsOf = (message: { fields: { name: string; value: unknown; unit?: string }[] }) =>
  Object.fromEntries(message.fields.map(({ name, value, unit }) => [name, unit ? `${value} ${unit}` : value]));

describe("network monitor", () => {
  it("decodes each message into named fields with units, leaving out reserved bits", () => {
    const monitor = networkMonitor(() => new Date(0));
    const battery = { ...profiles.battery!.template, src: 21 };
    for (const line of new DeviceBus({ devices: [battery] }, () => true, 0, { steady: true }).tick(0)) {
      monitor.record(line, "device");
    }
    const [message] = monitor.snapshot().messages;
    expect(message).toMatchObject({ origin: "device", src: 21, pgn: 127508, name: "Battery Status", prio: 6, dst: 255 });
    expect(fieldsOf(message!)).toMatchObject({
      Instance: battery.instance, Voltage: `${battery.values.voltage} V`, Current: `${battery.values.current} A`,
    });
    expect(message!.frames).toHaveLength(1);
    expect(message!.fields.some(field => field.name.startsWith("Reserved"))).toBe(false);
  });

  it("reassembles fast packets and keeps the latest message per source, PGN and instance", () => {
    let now = 0;
    const monitor = networkMonitor(() => new Date(now));
    const engine = { ...profiles[ENGINE_GATEWAY]!.template, src: 66 };
    const bus = new DeviceBus(defaultConfig(), () => true, 0, { steady: true });
    const tanks = defaultConfig().devices.filter(d => d.role === "tank").length;
    for (now of [0, 1000, 2000]) for (const line of bus.tick(now)) monitor.record(line, "device");
    const { latest } = monitor.snapshot();
    const dynamic = latest.find(m => m.src === engine.src && m.pgn === 127489)!;
    expect(dynamic.frames.length).toBeGreaterThan(1);
    expect(fieldsOf(dynamic)).toMatchObject({ "Fuel Rate": "22.5 L/h", "Alternator Potential": "14.2 V" });
    expect(dynamic).toMatchObject({ count: 3, intervalMs: 1000 });
    expect(latest.filter(m => m.pgn === 127505)).toHaveLength(tanks);
  });

  it("decodes untimed client commands and starts a new generation on reset", () => {
    const monitor = networkMonitor();
    monitor.record("1CEF4B0E 66 99 08 DF 01 FF 01 00", "client");
    expect(monitor.snapshot().messages[0]).toMatchObject({ origin: "client", src: 14, dst: 75, pgn: 61184 });
    const { generation, seq } = monitor.snapshot();
    monitor.reset();
    expect(monitor.snapshot()).toMatchObject({ generation: generation + 1, seq, messages: [], latest: [] });
  });

  it("reassembles ISO transport broadcasts and shows proprietary frames canboat can't decode", () => {
    const monitor = networkMonitor(() => new Date(0));
    const config = { devices: [profiles["simrad-nsx-3012uw"]!.template, profiles.switch!.template] };
    for (const line of new DeviceBus(config, () => true, 0, { steady: true }).tick(0)) monitor.record(line, "device");
    const { latest } = monitor.snapshot();
    const satellites = latest.find(m => m.pgn === 129540)!;
    expect(satellites).toMatchObject({ src: profiles["simrad-nsx-3012uw"]!.template.src + 1, name: "GNSS Sats in View" });
    expect(satellites.frames).toHaveLength(22);
    expect(fieldsOf(satellites)).toMatchObject({ "Sats in View": 12 });
    expect(latest.some(m => m.pgn === 60416 || m.pgn === 60160)).toBe(false);
    const raw = latest.find(m => m.pgn === 65302)!;
    expect(raw).toMatchObject({ name: "Proprietary (not decoded)", fields: [{ name: "Data" }] });
  });

  it("names every address of a multi-node device", () => {
    const pilot = { ...profiles["simrad-nac-2"]!.template };
    expect(networkDevices({ devices: [pilot] }).map(d => [d.src, d.model])).toEqual([
      [pilot.src, "NAC-2   _Autopilot"], [pilot.src + 1, "NAC-2   _Rudder feedback"],
      [pilot.src + 2, "NAC-2   _Virtual rudder feedbac"],
    ]);
  });

  it("names configured senders by manufacturer, model and installer label", () => {
    const shunt = { ...profiles.battery!.template, label: "House bank" };
    expect(networkDevices({ devices: [shunt] })).toEqual([expect.objectContaining({
      src: shunt.src, manufacturer: "Victron Energy", model: shunt.modelId, name: "House bank",
    })]);
  });
});
