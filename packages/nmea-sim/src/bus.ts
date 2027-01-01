import {
  encode60928, encode126996Payload, encode126998Payload, encode127488, encode127489Payload, encode127505,
  encode127506Payload, encode127508, encode128267, encode129026, encode129284Payload, encode130060Payload,
  encode130306, encodeFastPacket, formatYdwgLine,
} from "./codec.js";
import type { CZoneSwitching } from "./czone.js";
import { fluctuatingValues } from "./fluctuations.js";
import type { GatewayFrame, VirtualBus } from "./gateway.js";
import {
  deviceNodes, DIGITAL_SWITCH, ENGINE_GATEWAY, hasChannelLabels, isChannel, profiles, stopEngine, switchBankKeys,
  validateConfig,
  type BusConfig, type Device,
} from "./profiles.js";
import { replayFrames, type ReplayMessage } from "./replay.js";
import { channelState, readVreg, VREG_PGN, vregLines, vregNack, type SwitchChannel } from "./vreg.js";

/** How often channel labels repeat when CZone doesn't set its own period. */
export const LABEL_PERIOD_MS = 5000;

// Sample once so live readings and the RAW encoder agree. Measurements fluctuate around the
// saved readings; switches and settings stay exactly as set.
function sample(d: Device, elapsed: number, steady: boolean) {
  if (!steady) return fluctuatingValues(d, elapsed);
  const values = { ...d.values };
  if (d.role === ENGINE_GATEWAY) stopEngine(values);
  return values;
}

export interface DeviceBusOptions {
  czone?: CZoneSwitching;
  /** Send the saved readings exactly, without fluctuation. For tests that check encodings. */
  steady?: boolean;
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
  for (const key of Object.keys(values).filter(isChannel)) channels[Number(key.slice(2))] = values[key]!;
  return channels;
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
    case "battery": {
      return [single(6, 127508, encode127508(d.instance, v.voltage!, v.current!, v.temperature!, sid))];
    }
    case "tank":
      return [single(6, 127505, encode127505(d.instance, v.fluid!, v.level!, v.capacity!))];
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
  // Replay devices time every message on its own. Keyed by the device's base address.
  private replays = new Map<number, Map<ReplayMessage, { due: number; count: number }>>();
  private samples = new Map<number, Device["values"]>();
  // Sequence numbers belong to the sender. A global counter repeats the same
  // fast-packet sequence on every tick when there are eight active devices.
  private sequences = new Map<number, number>();
  private started: number;
  private config: BusConfig;
  private nextCZoneStatus = 0;
  private nextLabels = 0;
  private readonly czone?: CZoneSwitching;
  private readonly steady: boolean;

  constructor(
    config: BusConfig,
    private readonly onCommand: (config: BusConfig) => boolean,
    now = Date.now(),
    { czone, steady = false }: DeviceBusOptions = {},
  ) {
    validateConfig(config);
    const outside = czone?.config.circuits.find(c => !Object.hasOwn(profiles.switch!.fields, `ch${c.channel}`));
    if (outside) throw new Error(`CZone circuit ${outside.name} uses channel ${outside.channel}, which the switch bank doesn't have.`);
    this.config = config;
    this.started = now;
    this.czone = czone;
    this.steady = steady;
  }

  /** The CZone COI bank that the CZone circuits are mapped onto, while emulation is on. */
  private isCZoneBank(d: Device) {
    return d.role === "switch" && d.instance === this.czone?.config.bankInstance;
  }

  private czoneDevice() {
    return this.active().find(d => this.isCZoneBank(d));
  }

  /**
   * The bank's channels as 127501 reports them. A CZone circuit is a configured output, so it is on
   * or off, never unavailable; in proprietary mode it reports only through 65284.
   */
  private czoneBankValues(values: Device["values"]) {
    const reported = this.czone!.reports(127501);
    const next = { ...values };
    for (const { channel } of this.czone!.config.circuits) {
      const key = `ch${channel}`;
      if (!reported) next[key] = 3;
      else if (next[key] === 3) next[key] = 0;
    }
    return next;
  }

  private czoneStatus(device: Device, now: number, modules?: Iterable<number>) {
    const values = sample(device, now - this.started, this.steady);
    return this.czone!.status(channelsOf(values), device.src, new Date(now), modules);
  }

  private active(dst = 255) {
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
    const values = sample(device, date.getTime() - this.started, this.steady);
    this.samples.set(device.src, values);
    return frames({ ...device, values }, this.sequence(device.src), date);
  }

  /**
   * Sends the replay messages that are due, or with `pgn`, every variant of that PGN right away.
   * Periods are the observed ones; a device period above 1000 ms slows all of them in proportion.
   */
  private replay(device: Device, date: Date, pgn?: number) {
    const now = date.getTime();
    const scale = Math.max(1, device.periodMs / 1000);
    let timers = this.replays.get(device.src);
    if (!timers) this.replays.set(device.src, timers = new Map());
    let values: Device["values"] | undefined;
    const lines: string[] = [];
    const bank = this.isCZoneBank(device);
    for (const { src, node } of deviceNodes(device)) {
      for (const message of node!.messages) {
        // The emulation reports this bank's 65284 from its channels; a second, fixed one would contradict it.
        if (bank && message.pgn === 65284) continue;
        const timer = timers.get(message) ?? { due: now, count: 0 };
        if (pgn === undefined ? now < timer.due : message.pgn !== pgn) continue;
        const period = message.periodMs * scale;
        if (pgn === undefined) timer.due = now - ((now - timer.due) % period) + period;
        if (!values) {
          const sampled = sample(device, now - this.started, this.steady);
          this.samples.set(device.src, sampled);
          values = bank ? this.czoneBankValues(sampled) : sampled;
        }
        const context = { instance: device.instance, sid: timer.count++ % 253, values };
        timers.set(message, timer);
        lines.push(...replayFrames(message, src, context, () => this.sequence(src), date));
      }
    }
    return lines;
  }

  private forget(src: number) {
    this.next.delete(src);
    this.samples.delete(src);
    this.replays.delete(src);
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
      if (old.label !== d.label) claims.push(...this.identity(126998, d, date));
      if (JSON.stringify(this.channelLabels(old)) !== JSON.stringify(this.channelLabels(d))) {
        claims.push(...this.labels(d, date));
      }
    }
    return claims;
  }

  private reconfigure(config: BusConfig, now: number) {
    const previous = new Map(this.active().map(d => [d.src, d]));
    this.config = config;
    const claims: string[] = [];
    for (const d of this.active()) {
      const old = previous.get(d.src);
      previous.delete(d.src);
      if (!old || old.role !== d.role || old.manufacturerCode !== d.manufacturerCode || old.uniqueNumber !== d.uniqueNumber) {
        claims.push(...this.identity(60928, d, new Date(now)));
      }
      if (!old || JSON.stringify(old) !== JSON.stringify(d)) this.forget(d.src);
    }
    // Only removed or powered-off sources remain.
    for (const src of previous.keys()) this.forget(src);
    return claims;
  }

  /**
   * Names for the channels this device reports: the saved label, else the CZone circuit name. In
   * proprietary mode CZone channels aren't in 127501, so nothing names them.
   */
  private channelLabels(device: Device): Array<[number, string]> {
    if (!hasChannelLabels(device.role)) return [];
    const czone = this.isCZoneBank(device) ? this.czone : undefined;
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

  /** Address claim, product or configuration information from each address the device claims. */
  private identity(pgn: 60928 | 126996 | 126998, d: Device, date: Date, dst = 255) {
    const profile = profiles[d.role]!;
    return deviceNodes(d).filter(n => dst === 255 || dst === n.src).flatMap(({ src, uniqueNumber, modelId, node }) => {
      if (pgn === 60928) {
        const bytes = encode60928({
          uniqueNumber, manufacturerCode: d.manufacturerCode,
          deviceFunction: node?.deviceFunction ?? profile.deviceFunction, deviceClass: node?.deviceClass ?? profile.deviceClass,
        });
        return [formatYdwgLine(6, pgn, src, bytes, "R", 255, date)];
      }
      const bytes = pgn === 126998 ? encode126998Payload(d.label) : encode126996Payload({
        modelId, serialCode: d.serialCode, productCode: profile.productCode,
        softwareVersion: node?.softwareVersion ?? "1.0", modelVersion: node ? node.modelVersion ?? "" : "Lab",
      });
      return encodeFastPacket(6, pgn, src, bytes, this.sequence(src), date);
    });
  }

  discover(pgn: 60928 | 126996 | 126998 | 130060, dst: number, date = new Date()) {
    if (pgn === 130060) return this.active(dst).flatMap(d => this.labels(d, date));
    return this.active().flatMap(d => this.identity(pgn, d, date, dst));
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
    const device = this.active().find(d => profiles[d.role]!.switchBank && d.instance === bank);
    if (!device) return [];
    const czone = this.isCZoneBank(device) ? this.czone : undefined;
    if (czone && Object.keys(changes).some(ch => czone.onChannel(Number(ch))) && !czone.accepts(127502)) {
      changes = Object.fromEntries(Object.entries(changes).filter(([ch]) => !czone.onChannel(Number(ch))));
    }
    const keys = switchBankKeys(device.role)!;
    const updated = this.setValues(device, Object.fromEntries(Object.entries(changes)
      .flatMap(([indicator, on]) => keys[Number(indicator)] ? [[keys[Number(indicator)]!, on]] : [])));
    if (!updated) return [];
    const lines = this.replay(updated, new Date(now), 127501);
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
    const value = device.values[`ch${channel}`];
    if ((value === 3 ? 0 : value) === (result.on ? 1 : 0)) return [];
    const updated = this.setChannels(device, { [channel]: result.on ? 1 : 0 });
    if (!updated || !this.czone.config.reportOnChange) return [];
    return [
      ...this.czoneStatus(updated, now, [statusModule]),
      ...(this.czone.reports(127501) ? this.replay(updated, new Date(now), 127501) : []),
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
      if (profiles[d.role]!.nodes) {
        lines.push(...this.replay(d, date));
        continue;
      }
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
