import { FromPgn, lookupEnumerationName } from "@canboat/canboatjs";
import { getPgn } from "@canboat/canboatjs/dist/pgns.js";
import {
  deviceNodes, formatYdwgLine, isFastPacket, parseYdwgLine, type BusConfig,
} from "../../../packages/nmea-sim/dist/index.js";

export type FieldValue = string | number | boolean | null;

export interface NetworkField {
  name: string;
  /** canboat's decoded value in SI units, an enum name, or null when the field is not available. */
  value: FieldValue;
  unit?: string;
}

export interface NetworkMessage {
  seq: number;
  time: string;
  /** Sent by a virtual device, or written to the lab by a TCP client. */
  origin: "device" | "client";
  src: number;
  dst: number;
  prio: number;
  pgn: number;
  name: string;
  fields: NetworkField[];
  /** Data bytes of each CAN frame, in hex. Fast packets span several frames. */
  frames: string[];
}

export interface LatestMessage extends NetworkMessage {
  key: string;
  count: number;
  /** Smoothed time between repeats, or null until it has repeated. */
  intervalMs: number | null;
}

const LOG_LIMIT = 1000;
// Fields that tell repeated messages from one sender apart, in order of preference.
const IDENTIFYING = ["Instance", "Hardware Channel ID", "Dipswitch", "Register Id"];

function unitsOf(pgn: number, id: string) {
  const definition = getPgn(pgn)?.find(d => d.Id === id) ?? getPgn(pgn)?.[0];
  const units = new Map<string, string>();
  const skip = new Set<string>();
  for (const field of definition?.Fields ?? []) {
    if (field.Unit) units.set(field.Name, field.Unit);
    if (field.FieldType === "RESERVED" || field.FieldType === "SPARE") skip.add(field.Name);
  }
  return { units, skip };
}

// Repeating groups and bit lists become one named field each.
function flatten(name: string, value: unknown, unit: (name: string) => string | undefined, out: NetworkField[]) {
  if (Array.isArray(value)) {
    if (value.some(item => item && typeof item === "object")) {
      value.forEach((item, i) => flatten(`${name} ${i + 1}`, item, unit, out));
    } else {
      out.push({ name, value: value.length ? value.join(", ") : "None" });
    }
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) flatten(name ? `${name} · ${key}` : key, item, unit, out);
  } else {
    const leaf = name.split(" · ").at(-1)!;
    out.push({ name, value: value as FieldValue, ...(unit(leaf) && { unit: unit(leaf) }) });
  }
}

/** Decodes every RAW line on the lab's network into messages, keeping a log and the latest of each. */
export function networkMonitor(now: () => Date = () => new Date()) {
  // mixedFormat: a reassembled broadcast must not switch canboat out of frame-by-frame parsing.
  const options = { returnNulls: true, useCamel: false, resolveEnums: true, format: -1, mixedFormat: true };
  let parser = new FromPgn(options);
  let log: NetworkMessage[] = [];
  let latest = new Map<string, LatestMessage>();
  let pending = new Map<string, string[]>();
  // ISO TP broadcasts being reassembled, by sender. canboat doesn't do this itself.
  let transports = new Map<string, { pgn: number; size: number; data: number[]; frames: string[] }>();
  let seq = 0;
  let generation = 0;

  function record(line: string, origin: NetworkMessage["origin"]) {
    const frame = parseYdwgLine(line);
    if (!frame) return;
    const { prio, pgn, src, dst, data } = frame;
    const hex = data.map(b => b.toString(16).padStart(2, "0")).join(" ");
    const sender = `${origin}:${src}`;
    if (pgn === 60416 && data[0] === 32 && data.length === 8) {
      transports.set(sender, {
        pgn: data[5]! | (data[6]! << 8) | (data[7]! << 16), size: data[1]! | (data[2]! << 8), data: [], frames: [hex],
      });
      return;
    }
    const transport = pgn === 60160 ? transports.get(sender) : undefined;
    if (transport) {
      // Packets are numbered from 1; drop the broadcast if one is missing.
      if (data[0] !== transport.frames.length) return void transports.delete(sender);
      transport.data.push(...data.slice(1));
      transport.frames.push(hex);
      if (transport.data.length < transport.size) return;
      transports.delete(sender);
      const bytes = transport.data.slice(0, transport.size).map(b => b.toString(16).padStart(2, "0"));
      const whole = [now().toISOString(), prio, transport.pgn, src, dst, transport.size, ...bytes].join(",");
      const decoded = parser.parseString(whole);
      if (decoded) publish({ origin, src, dst, prio, pgn: transport.pgn, data, frames: transport.frames }, decoded);
      return;
    }
    const key = `${origin}:${src}:${pgn}:${dst}`;
    const frames = [...(pending.get(key) ?? []), hex];
    // Clients may omit the timestamp; canboat only reads timed RAW lines.
    const timed = formatYdwgLine(prio, pgn, src, data, origin === "client" ? "T" : "R", dst, now());
    let decoded = parser.parseString(timed);
    // canboat has no definition for some proprietary single frames, e.g. CZone's 65302. Show their bytes.
    if (!decoded && pgn >= 65280 && !isFastPacket(pgn, data.length)) {
      decoded = { description: "Proprietary (not decoded)", fields: { Data: hex } } as unknown as typeof decoded;
    }
    if (!decoded) {
      pending.set(key, frames.slice(-32));
      return;
    }
    pending.delete(key);
    publish({ origin, src, dst, prio, pgn, data, frames }, decoded);
  }

  function publish(
    { origin, src, dst, prio, pgn, data, frames }:
      Pick<NetworkMessage, "origin" | "src" | "dst" | "prio" | "pgn" | "frames"> & { data: number[] },
    decoded: NonNullable<ReturnType<FromPgn["parseString"]>>,
  ) {
    const key = `${origin}:${src}:${pgn}:${dst}`;
    // canboat names the matched definition; proprietary PGNs have several.
    const variant = (decoded as unknown as { id?: string }).id ?? "";
    const { units, skip } = unitsOf(pgn, variant);
    const fields: NetworkField[] = [];
    for (const [name, value] of Object.entries(decoded.fields ?? {})) {
      if (skip.has(name)) continue;
      flatten(name, value, field => units.get(field), fields);
    }
    const message: NetworkMessage = {
      seq: ++seq, time: now().toISOString(), origin, src, dst, prio, pgn,
      name: decoded.description ?? `PGN ${pgn}`, fields, frames,
    };
    log.push(message);
    if (log.length > LOG_LIMIT) log = log.slice(-LOG_LIMIT);

    const values = Object.fromEntries(fields.map(field => [field.name, field.value]));
    const identity = IDENTIFYING.find(name => values[name] !== undefined && values[name] !== null);
    // Victron registers carry the channel in the first byte after the register ID.
    const channel = pgn === 61184 && data[0] === 0x66 ? `:${data[4]}` : "";
    const id = `${key}:${variant}:${identity ? values[identity] : ""}${channel}`;
    const previous = latest.get(id);
    const gap = previous ? Date.parse(message.time) - Date.parse(previous.time) : null;
    latest.set(id, {
      ...message, key: id, count: (previous?.count ?? 0) + 1,
      intervalMs: gap === null ? null : previous?.intervalMs == null ? gap : Math.round(previous.intervalMs * 0.7 + gap * 0.3),
    });
  }

  return {
    record,
    /** Forget everything, e.g. when another boat becomes active and source addresses are reused. */
    reset() {
      parser = new FromPgn(options);
      log = [];
      latest = new Map();
      pending = new Map();
      transports = new Map();
      generation++;
    },
    /** Up to 300 messages after `since`, newest last, and the latest message of each kind. */
    snapshot(since = 0) {
      return {
        generation, seq,
        messages: log.filter(message => message.seq > since).slice(-300),
        latest: [...latest.values()].sort((a, b) => a.src - b.src || a.pgn - b.pgn || a.key.localeCompare(b.key)),
      };
    },
  };
}

/** What each configured source looks like on the network: who made it, what it is and its installer label. */
export function networkDevices(config: BusConfig) {
  return config.devices.flatMap(device => deviceNodes(device).map(({ src, modelId }) => ({
    src,
    manufacturer: lookupEnumerationName("MANUFACTURER_CODE", device.manufacturerCode) ?? `Manufacturer ${device.manufacturerCode}`,
    model: modelId,
    name: device.label ?? null,
    role: device.role,
    instance: device.instance,
    online: device.online,
  })));
}
