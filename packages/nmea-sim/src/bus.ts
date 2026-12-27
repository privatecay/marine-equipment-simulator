import {
  encode60928, encode126996Payload, encode126998Payload, encode127488, encode127489Payload, encode127501,
  encode127505, encode127506Payload, encode127508, encode128259, encode128267, encode129026, encode129284Payload,
  encode130060Payload, encode130306, encode130312, encodeFastPacket, formatYdwgLine,
} from "./codec.js";
import type { CZoneSwitching } from "./czone.js";
import { fluctuatingValues } from "./fluctuations.js";
import type { GatewayFrame, VirtualBus } from "./gateway.js";
import {
  circuits, DIGITAL_SWITCH, ENGINE_GATEWAY, hasChannelLabels, isChannel, profiles, validateConfig, type BusConfig, type Device,
} from "./profiles.js";
import { channelState, readVreg, VREG_PGN, vregLines, vregNack, type SwitchChannel } from "./vreg.js";

/** How often channel labels repeat when CZone doesn't set its own period. */
export const LABEL_PERIOD_MS = 5000;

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
  if (d.role === ENGINE_GATEWAY && values.rpm === 0) values.fuelRate = values.load = 0;
  return values;
}

/** STAR-Power channels as VREG channels: chN at index N − 1, with dimN as its level if dimmable. */
function switchChannels(values: Device["values"]): SwitchChannel[] {
  return Object.keys(values).filter(isChannel).map(key => {
    const n = Number(key.slice(2));
    const level = values[`dim${n}`];
    return { index: n - 1, on: values[key] === 1, ...(level !== undefined && { level }) };
  });
}

function channelsOf(values: Device["values"]) {
  const channels: Record<number, number> = {};
  circuits.forEach((_, i) => { channels[i + 1] = values[`ch${i + 1}`]!; });
  return channels;
}

function frames(d: Device, seq: number, date: Date, czone?: CZoneSwitching) {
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
      const channels = channelsOf(v);
      // In proprietary mode CZone circuits report only through 65284.
      if (czone && d.instance === czone.config.bankInstance && !czone.reports(127501)) {
        for (const c of czone.config.circuits) delete channels[c.channel];
      }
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
    case ENGINE_GATEWAY: {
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
    case DIGITAL_SWITCH:
      return channelState(d.src, switchChannels(v), date);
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
  private nextCZoneStatus = 0;
  private nextLabels = 0;

  constructor(
    config: BusConfig,
    private readonly onCommand: (config: BusConfig) => boolean,
    now = Date.now(),
    private readonly czone?: CZoneSwitching,
  ) {
    validateConfig(config);
    const outside = czone?.config.circuits.find(c => c.channel > circuits.length);
    if (outside) throw new Error(`CZone circuit ${outside.name} uses channel ${outside.channel}; the switch bank has ${circuits.length}.`);
    this.config = config;
    this.started = now;
  }

  /** The CZone Control 1: the powered switch bank the CZone circuits are mapped onto. */
  private czoneDevice() {
    const bank = this.czone?.config.bankInstance;
    return bank === undefined ? undefined : this.active().find(d => d.role === "switch" && d.instance === bank);
  }

  private czoneStatus(device: Device, now: number, modules?: Iterable<number>) {
    const values = sample(device, this.config.scenario, now - this.started);
    return this.czone!.status(channelsOf(values), device.src, new Date(now), modules);
  }

  private active(dst = 255) {
    if (this.config.scenario === "bus-silent") return [];
    return this.config.devices.filter(d => d.online && (dst === 255 || dst === d.src));
  }

  get labelPeriodMs() {
    return this.czone?.config.labelPeriodMs ?? LABEL_PERIOD_MS;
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
    return frames({ ...device, values }, this.sequence(device.src), date, this.czone);
  }

  configure(config: BusConfig, now = Date.now()) {
    validateConfig(config);
    // A channel edited in the manager acts like a CZone keypad press: status, but no command frame.
    const before = this.czoneDevice();
    const previous = new Map(this.active().map(d => [d.src, d]));
    const claims = this.reconfigure(config, now);
    const after = this.czoneDevice();
    if (this.czone?.config.reportOnChange && before && after && before.src === after.src) {
      const modules = this.czone.changedModules(channelsOf(before.values), channelsOf(after.values));
      if (modules.size) claims.push(...this.czoneStatus(after, now, modules));
    }
    // Announce edited labels so connected clients needn't ask again.
    const date = new Date(now);
    for (const d of this.active()) {
      const old = previous.get(d.src);
      if (!old) continue;
      if (old.label !== d.label) claims.push(...this.configurationInfo(d, date));
      if (JSON.stringify(this.channelLabels(old)) !== JSON.stringify(this.channelLabels(d))) {
        claims.push(...this.labels(d, date));
      }
    }
    return claims;
  }

  private reconfigure(config: BusConfig, now: number) {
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

  /**
   * Names for the channels this device reports: the saved label, else the CZone circuit name. In
   * proprietary mode CZone channels aren't in 127501, so nothing names them.
   */
  private channelLabels(device: Device): Array<[number, string]> {
    if (!hasChannelLabels(device.role)) return [];
    const bank = device.role === "switch" && device.instance === this.czone?.config.bankInstance;
    const czone = bank ? this.czone : undefined;
    return Object.keys(profiles[device.role]!.fields).filter(isChannel).flatMap((key): Array<[number, string]> => {
      const channel = Number(key.slice(2));
      const circuit = czone?.onChannel(channel);
      if (circuit && !czone!.reports(127501)) return [];
      const label = device.channelLabels?.[`ch${channel}`] ?? circuit?.name;
      return label ? [[channel, label]] : [];
    });
  }

  /**
   * One 130060 per named channel. For a 127501 bank, indicator N of bank B is instance field 1,
   * parameter field N + 1. For VE.Can digital switching the label is the channel's custom name
   * (parameter field 0); using the VREG channel index as hardware channel ID is assumed.
   */
  private labels(device: Device, date: Date) {
    const vreg = device.role === DIGITAL_SWITCH;
    return this.channelLabels(device).flatMap(([channel, label]) => encodeFastPacket(6, 130060, device.src,
      encode130060Payload(vreg
        ? { hardwareChannelId: channel - 1, pgn: VREG_PGN, parameterField: 0, label }
        : { hardwareChannelId: channel, pgn: 127501, instanceField: 1, instance: device.instance, parameterField: channel + 1, label }),
      this.sequence(device.src), date));
  }

  private configurationInfo(device: Device, date: Date) {
    return encodeFastPacket(6, 126998, device.src, encode126998Payload(device.label), this.sequence(device.src), date);
  }

  discover(pgn: 60928 | 126996 | 126998 | 130060, dst: number, date = new Date()) {
    if (pgn === 130060) return this.active(dst).flatMap(d => this.labels(d, date));
    if (pgn === 126998) return this.active(dst).flatMap(d => this.configurationInfo(d, date));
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

  private setChannels(device: Device, changes: Record<number, number>) {
    return this.setValues(device, Object.fromEntries(Object.entries(changes).map(([ch, value]) => [`ch${ch}`, value])));
  }

  /** Saves reading changes. Returns the updated device, or nothing if saving failed. */
  private setValues(device: Device, changes: Record<string, number>) {
    const values = { ...device.values };
    for (const [key, value] of Object.entries(changes)) {
      if (key in values) values[key] = value;
    }
    const updated = { ...device, values };
    if (JSON.stringify(values) !== JSON.stringify(device.values)) {
      const config = { ...this.config, devices: this.config.devices.map(d => d === device ? updated : d) };
      if (!this.onCommand(config)) return;
      this.config = config;
    }
    return updated;
  }

  command(bank: number, changes: Record<number, number>, now = Date.now()) {
    const device = this.active().find(d => d.role === "switch" && d.instance === bank);
    if (!device) return [];
    const czone = device === this.czoneDevice() ? this.czone : undefined;
    if (czone && Object.keys(changes).some(ch => czone.onChannel(Number(ch))) && !czone.accepts(127502)) {
      changes = Object.fromEntries(Object.entries(changes).filter(([ch]) => !czone.onChannel(Number(ch))));
    }
    const updated = this.setChannels(device, changes);
    if (!updated) return [];
    const lines = this.transmit(updated, new Date(now));
    if (czone?.config.reportOnChange) {
      const modules = czone.changedModules(channelsOf(device.values), channelsOf(updated.values));
      if (modules.size) lines.push(...this.czoneStatus(updated, now, modules));
    }
    return lines;
  }

  /**
   * VE.Can digital switching requests and control (VREG on 61184) and CZone 65280 on/off commands.
   * The gateway has already recorded both as violations.
   */
  receive(frame: GatewayFrame, now = Date.now()) {
    if (frame.pgn === VREG_PGN) return this.receiveVreg(frame, new Date(now));
    const device = this.czoneDevice();
    if (!this.czone || frame.pgn !== 65280 || !device) return [];
    const result = this.czone.receive(frame.src, frame.data, now);
    if (!result) return [];
    const { channel, statusModule } = result.circuit;
    if (device.values[`ch${channel}`] === (result.on ? 1 : 0)) return [];
    const updated = this.setChannels(device, { [channel]: result.on ? 1 : 0 });
    if (!updated || !this.czone.config.reportOnChange) return [];
    return [
      ...this.czoneStatus(updated, now, [statusModule]),
      ...(this.czone.reports(127501) ? this.transmit(updated, new Date(now)) : []),
    ];
  }

  /**
   * Replies are broadcast. Requests may be broadcast, but only addressed requests are NACKed, and
   * commands must be addressed to the device.
   */
  private receiveVreg(frame: GatewayFrame, date: Date) {
    return this.active(frame.dst).filter(d => d.role === DIGITAL_SWITCH).flatMap(d => {
      const channels = switchChannels(d.values);
      const message = readVreg(frame.data, channels.length);
      const addressed = frame.dst === d.src;
      if (!message) return [];
      if (message.kind === "request") {
        if (message.nack === undefined) return vregLines(d.src, channels, message.registers, date);
        return addressed ? [vregNack(d.src, frame.src, message.nack, undefined, date)] : [];
      }
      if (!addressed) return [];
      if (message.kind === "nack") return [vregNack(d.src, frame.src, message.register, message.code, date)];
      const { index, on, level } = message.change;
      const changes: Record<string, number> = {};
      if (on !== undefined) changes[`ch${index + 1}`] = on ? 1 : 0;
      if (level !== undefined && `dim${index + 1}` in d.values) changes[`dim${index + 1}`] = level;
      const updated = this.setValues(d, changes);
      return updated ? channelState(d.src, switchChannels(updated.values).filter(c => c.index === index), date) : [];
    });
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
    if (this.czone) {
      this.czone.expire(now);
      const device = this.czoneDevice();
      if (device && now >= this.nextCZoneStatus) {
        this.nextCZoneStatus = now + this.czone.config.statusPeriodMs;
        lines.push(...this.czoneStatus(device, now));
      }
    }
    if (now >= this.nextLabels) {
      this.nextLabels = now + this.labelPeriodMs;
      for (const d of this.active()) lines.push(...this.labels(d, date));
    }
    return lines;
  }
}
