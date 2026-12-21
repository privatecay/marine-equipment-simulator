import {
  encode60928, encode126996Payload, encode127488, encode127489Payload, encode127501,
  encode127505, encode127506Payload, encode127508, encode128259, encode128267, encode129026, encode129284Payload, encode130306, encode130312,
  encodeFastPacket, formatYdwgLine,
} from "./codec.js";
import { fluctuatingValues } from "./fluctuations.js";
import type { VirtualBus } from "./gateway.js";
import { circuits, profiles, validateConfig, type BusConfig, type Device } from "./profiles.js";

// Apply scenario changes once so live readings and the RAW encoder use the same sample.
function sample(d: Device, scenario: string, elapsed: number) {
  const values = scenario === "fluctuating" ? fluctuatingValues(d, elapsed) : { ...d.values };
  const anchored = scenario === "anchored-overnight" || scenario === "bedtime-exception";
  if (d.role === "switch" && d.instance === 0) {
    if (anchored) {
      values.ch1 = values.ch2 = 1;
      values.ch3 = values.ch4 = scenario === "bedtime-exception" ? 1 : 0;
    }
    if (scenario === "bilge-cycle") values.ch7 = elapsed % 12000 < 4000 ? 1 : 0;
  }
  if (d.role === "battery" && d.instance === 0 && scenario === "battery-sag") {
    values.voltage = Math.min(values.voltage!, Math.max(11.1, 11.92 - elapsed * 0.00003));
    values.current = -28.4;
  }
  if (anchored && "speed" in values) values.speed = 0;
  if (anchored && "rpm" in values) values.rpm = 0;
  if (d.role === "s270" && values.rpm === 0) values.fuelRate = values.load = 0;
  return values;
}

function frames(d: Device, seq: number, date: Date) {
  const single = (prio: number, pgn: number, bytes: number[]) =>
    formatYdwgLine(prio, pgn, d.src, bytes, "R", 255, date);
  const v = d.values;
  const sid = seq % 253;
  const channels = profiles[d.role]!.dcChannels;
  if (channels) {
    // One virtual GX sender, consecutive data instances. Share the sample SID,
    // but never reuse a fast-packet sequence for two channels in the same tick.
    return channels.flatMap(({ voltage, current, dcType }, offset) => {
      const instance = d.instance + offset;
      const lines = dcType === undefined ? [] : encodeFastPacket(6, 127506, d.src,
        encode127506Payload(instance, dcType, sid), seq * channels.length + offset, date);
      lines.push(single(6, 127508, encode127508(instance, v[voltage]!, v[current]!, null, sid)));
      return lines;
    });
  }
  switch (d.role) {
    case "switch": {
      const channels: Record<number, number> = {};
      circuits.forEach((_, i) => { channels[i + 1] = v[`ch${i + 1}`]!; });
      return [single(3, 127501, encode127501(d.instance, channels))];
    }
    case "battery": {
      return [single(6, 127508, encode127508(d.instance, v.voltage!, v.current!, v.temperature!, sid))];
    }
    case "tank":
      return [single(6, 127505, encode127505(d.instance, v.fluid!, v.level!, v.capacity!))];
    case "multisensor":
      return [
        single(3, 128267, encode128267(v.depth!, 0.4, sid)),
        single(5, 130312, encode130312(d.instance, v.temperature!, sid)),
        single(2, 128259, encode128259(v.speed! * 1852 / 3600, sid)),
      ];
    case "wind":
    case "environment": {
      const wind = single(2, 130306, encode130306(v.wind!, v.angle! * Math.PI / 180, 2, sid));
      return d.role === "wind" ? [wind] : [single(3, 128267, encode128267(v.depth!, 0.4, sid)), wind];
    }
    case "engine":
    case "s270": {
      return [
        single(2, 127488, encode127488(d.instance, v.rpm!)),
        ...encodeFastPacket(2, 127489, d.src, encode127489Payload({
          instance: d.instance, oilTempC: v.oil!, batteryVoltageV: v.voltage,
          fuelRateLph: v.fuelRate, engineLoadPct: v.load,
        }), seq, date),
      ];
    }
    case "navigation": {
      const course = v.course! * Math.PI / 180;
      const speed = v.speed! * 1852 / 3600;
      const bearing = v.bearing! * Math.PI / 180;
      const closing = speed * Math.cos(bearing - course);
      return [
        single(2, 129026, encode129026(course, speed, 0, sid)),
        ...encodeFastPacket(3, 129284, d.src, encode129284Payload({
          sid, distanceToWaypointM: v.distance! * 1852, bearingPositionToDestRad: bearing,
          waypointClosingVelocityMs: closing,
        }), seq, date),
      ];
    }
    default: throw new Error(`Unknown role ${d.role}`);
  }
}

export class DeviceBus implements VirtualBus {
  private next = new Map<number, number>();
  private samples = new Map<number, Device["values"]>();
  // Sequence numbers belong to the sender. A global counter repeats the same
  // fast-packet sequence on every tick when there are eight active devices.
  private sequences = new Map<number, number>();
  private started: number;
  private config: BusConfig;

  constructor(config: BusConfig, private readonly onCommand: (config: BusConfig) => boolean, now = Date.now()) {
    validateConfig(config);
    this.config = config;
    this.started = now;
  }

  private active(dst = 255) {
    if (this.config.scenario === "bus-silent") return [];
    return this.config.devices.filter(d => d.online && (dst === 255 || dst === d.src));
  }

  /** Last samples actually sent, kept separate from the editable configuration. */
  get liveReadings() {
    return Object.fromEntries(this.samples);
  }

  private sequence(src: number) {
    const seq = this.sequences.get(src) ?? 0;
    this.sequences.set(src, seq + 1);
    return seq;
  }

  private transmit(device: Device, date: Date) {
    const values = sample(device, this.config.scenario, date.getTime() - this.started);
    this.samples.set(device.src, values);
    return frames({ ...device, values }, this.sequence(device.src), date);
  }

  configure(config: BusConfig, now = Date.now()) {
    validateConfig(config);
    if (this.config.scenario !== config.scenario) {
      this.started = now;
      this.next.clear();
      this.samples.clear();
    }
    const previous = new Map(this.active().map(d => [d.src, d]));
    this.config = config;
    const claims: string[] = [];
    for (const d of this.active()) {
      const old = previous.get(d.src);
      previous.delete(d.src);
      if (!old || old.role !== d.role || old.manufacturerCode !== d.manufacturerCode || old.uniqueNumber !== d.uniqueNumber) {
        claims.push(...this.discover(60928, d.src, new Date(now)));
      }
      if (!old || JSON.stringify(old) !== JSON.stringify(d)) {
        this.next.delete(d.src);
        this.samples.delete(d.src);
      }
    }
    // Only removed or powered-off sources remain.
    for (const src of previous.keys()) this.samples.delete(src);
    return claims;
  }

  discover(pgn: 60928 | 126996, dst: number, date = new Date()) {
    return this.active(dst).flatMap(d => {
      const profile = profiles[d.role]!;
      if (pgn === 60928) {
        const bytes = encode60928({
          uniqueNumber: d.uniqueNumber, manufacturerCode: d.manufacturerCode,
          deviceFunction: profile.deviceFunction, deviceClass: profile.deviceClass,
        });
        return [formatYdwgLine(6, pgn, d.src, bytes, "R", 255, date)];
      }
      const bytes = encode126996Payload({ ...d, productCode: profile.productCode, softwareVersion: "1.0", modelVersion: "Lab" });
      return encodeFastPacket(6, pgn, d.src, bytes, this.sequence(d.src), date);
    });
  }

  command(bank: number, changes: Record<number, number>) {
    const device = this.active().find(d => d.role === "switch" && d.instance === bank);
    if (!device) return [];
    const values = { ...device.values };
    for (const [ch, value] of Object.entries(changes)) {
      if (`ch${ch}` in values) values[`ch${ch}`] = value;
    }
    const updated = { ...device, values };
    if (JSON.stringify(values) !== JSON.stringify(device.values)) {
      const config = { ...this.config, devices: this.config.devices.map(d => d === device ? updated : d) };
      if (!this.onCommand(config)) return [];
      this.config = config;
    }
    return this.transmit(updated, new Date());
  }

  tick(now = Date.now()) {
    const date = new Date(now);
    const lines: string[] = [];
    for (const d of this.active()) {
      const due = this.next.get(d.src) ?? now;
      if (now < due) continue;
      this.next.set(d.src, now - ((now - due) % d.periodMs) + d.periodMs);
      lines.push(...this.transmit(d, date));
    }
    return lines;
  }
}
