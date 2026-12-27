import { formatYdwgLine } from "./codec.js";

// Protocol reading: github.com/mattsmitchell/signalk-czone @ e4facaa (MIT). Not verified on
// hardware. Values marked as assumptions in the README are fields of CZoneConfig.

export type CZoneMode = "standard" | "proprietary";
type SequenceField = "source" | "circuitId" | "senderId";

export interface CZoneCircuit {
  name: string;
  /** Used in 65280 commands. Independent of the status module and bit. */
  circuitId: number;
  statusModule: number;
  statusBit: number;
  /** Switch bank channel that holds the circuit's on/off state. */
  channel: number;
}

export interface CZoneConfig {
  bankInstance: number;
  /** 65284 byte 3; varies between boats. */
  statusByte: number;
  statusPeriodMs: number;
  /**
   * How often circuit names go out as 130060 labels. They are also sent on request. Whether CZone
   * sends these is unverified; only channels reported in 127501 are labelled.
   */
  labelPeriodMs: number;
  reportOnChange: boolean;
  sequenceTimeoutMs: number;
  sequenceKey: SequenceField[];
  modes: Record<CZoneMode, { accepts: number[]; reports: number[] }>;
  /** Status bitmap of each module with all of our circuits off. */
  modules: Array<{ module: number; otherBits: number }>;
  circuits: CZoneCircuit[];
}

/**
 * Modules, other bits and the Nav Lights and Cockpit bits come from captures in the plugin's
 * tests. The other bits, all IDs and channels are invented; channels follow Conn's mock boat.
 */
export const CZONE_SEED = {
  bankInstance: 0,
  statusByte: "0x1F",
  statusPeriodMs: 1000,
  labelPeriodMs: 5000,
  reportOnChange: true,
  sequenceTimeoutMs: 1000,
  sequenceKey: ["source", "circuitId", "senderId"],
  modes: {
    standard: { accepts: [65280, 127502], reports: [65284, 127501] },
    proprietary: { accepts: [65280], reports: [65284] },
  },
  modules: [
    { module: "0x1A", otherBits: "0x00002A4C" },
    { module: "0x1C", otherBits: "0x000004B2" },
  ],
  circuits: [
    { name: "Cabin Battery", circuitId: "0x12", statusModule: "0x1A", statusBit: 0, channel: 1 },
    { name: "Anchor Light", circuitId: "0x13", statusModule: "0x1A", statusBit: 1, channel: 2 },
    { name: "Stereo", circuitId: "0x18", statusModule: "0x1A", statusBit: 8, channel: 3 },
    { name: "Aquarium", circuitId: "0x14", statusModule: "0x1A", statusBit: 5, channel: 4 },
    { name: "Cabin", circuitId: "0x15", statusModule: "0x1A", statusBit: 7, channel: 5 },
    { name: "Bilge Pump", circuitId: "0x16", statusModule: "0x1C", statusBit: 0, channel: 7 },
    { name: "Chartplotter", circuitId: "0x17", statusModule: "0x1C", statusBit: 2, channel: 10 },
    { name: "Nav Lights", circuitId: "0x10", statusModule: "0x1A", statusBit: 4, channel: 13 },
    { name: "Cockpit", circuitId: "0x11", statusModule: "0x1C", statusBit: 14, channel: 14 },
  ],
};

// Dimmer operations (F5, 95, 43/42 and FC) are out of scope and ignored as unknown.
const OPERATIONS = { on: [0xf1, 0x40], off: [0xf2, 0x40] } as const;
type Action = keyof typeof OPERATIONS;
const ACTIONS = Object.keys(OPERATIONS) as Action[];
const KNOWN_OPERATIONS: ReadonlySet<number> = new Set(Object.values(OPERATIONS).flat());
const SIGNATURE = [0x27, 0x99]; // Manufacturer 295 (BEP Marine), industry group 4 (Marine).

function hex(bytes: number | readonly number[]): string {
  return [bytes].flat().map(b => b.toString(16).padStart(2, "0").toUpperCase()).join(" ");
}

function integer(value: unknown, what: string, max: number, min = 0): number {
  const n = typeof value === "string" && /^0x[0-9a-f]+$/i.test(value) ? Number.parseInt(value, 16) : value;
  if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max) {
    throw new Error(`CZone config: ${what} must be an integer ${min}–${max}`);
  }
  return n;
}

function pgnList(value: unknown, allowed: number[], what: string): number[] {
  if (!Array.isArray(value) || !value.every(p => allowed.includes(p))) {
    throw new Error(`CZone config: ${what} must list only ${allowed.join(", ")}`);
  }
  return value;
}

/** Accepts numbers or "0x.." strings so module, bitmap and circuit IDs read like the captures. */
export function parseCZoneConfig(raw: unknown): CZoneConfig {
  const c = raw as Record<string, any>;
  if (!c || typeof c !== "object") throw new Error("CZone config must be a JSON object");
  const modes = {} as CZoneConfig["modes"];
  for (const mode of ["standard", "proprietary"] as const) {
    modes[mode] = {
      accepts: pgnList(c.modes?.[mode]?.accepts, [65280, 127502], `modes.${mode}.accepts`),
      reports: pgnList(c.modes?.[mode]?.reports, [65284, 127501], `modes.${mode}.reports`),
    };
  }
  const sequenceKey = c.sequenceKey as SequenceField[];
  if (!Array.isArray(sequenceKey) || !sequenceKey.every(f => ["source", "circuitId", "senderId"].includes(f))) {
    throw new Error("CZone config: sequenceKey may contain source, circuitId and senderId");
  }
  if (!Array.isArray(c.modules) || !Array.isArray(c.circuits)) throw new Error("CZone config: modules and circuits are required");
  const modules = c.modules.map((m: any, i: number) => ({
    module: integer(m?.module, `modules[${i}].module`, 0xff),
    otherBits: integer(m?.otherBits, `modules[${i}].otherBits`, 0xffffffff),
  }));
  const circuits = c.circuits.map((x: any, i: number): CZoneCircuit => {
    if (typeof x?.name !== "string" || !x.name.trim()) throw new Error(`CZone config: circuits[${i}].name is required`);
    if (x.name.length > 64) throw new Error(`CZone config: circuits[${i}].name is longer than 64 characters`);
    return {
      name: x.name,
      circuitId: integer(x.circuitId, `${x.name}.circuitId`, 0xffff),
      statusModule: integer(x.statusModule, `${x.name}.statusModule`, 0xff),
      statusBit: integer(x.statusBit, `${x.name}.statusBit`, 31),
      channel: integer(x.channel, `${x.name}.channel`, 28, 1),
    };
  });
  const unique = (what: string, keys: unknown[]) => {
    if (new Set(keys).size !== keys.length) throw new Error(`CZone config: duplicate ${what}`);
  };
  unique("module", modules.map(m => m.module));
  unique("circuit name", circuits.map(x => x.name));
  unique("circuit ID", circuits.map(x => x.circuitId));
  unique("channel", circuits.map(x => x.channel));
  unique("status module and bit", circuits.map(x => `${x.statusModule}:${x.statusBit}`));
  for (const x of circuits) {
    const module = modules.find(m => m.module === x.statusModule);
    if (!module) throw new Error(`CZone config: ${x.name} uses undefined module ${hex(x.statusModule)}`);
    if ((module.otherBits >>> x.statusBit) & 1) {
      throw new Error(`CZone config: ${x.name}'s own bit ${x.statusBit} is set in otherBits of module ${hex(x.statusModule)}`);
    }
  }
  return {
    bankInstance: integer(c.bankInstance, "bankInstance", 252),
    statusByte: integer(c.statusByte, "statusByte", 0xff),
    statusPeriodMs: integer(c.statusPeriodMs, "statusPeriodMs", 60_000, 100),
    // Absent from configs written before labels existed.
    labelPeriodMs: integer(c.labelPeriodMs ?? 5000, "labelPeriodMs", 600_000, 1000),
    reportOnChange: c.reportOnChange !== false,
    sequenceTimeoutMs: integer(c.sequenceTimeoutMs, "sequenceTimeoutMs", 60_000),
    sequenceKey,
    modes,
    modules,
    circuits,
  };
}

export interface CZoneOptions {
  mode: CZoneMode;
  config?: CZoneConfig;
  log?: (message: string) => void;
}

/**
 * Translates CZone 65280 on/off commands for the circuits mapped onto a switch bank, and
 * encodes 65284 status from that bank. The bank owns the state.
 */
export class CZoneSwitching {
  readonly mode: CZoneMode;
  readonly config: CZoneConfig;
  private readonly pending = new Map<string, { ops: number[]; at: number }>();
  private readonly log: (message: string) => void;

  constructor({ mode, config = parseCZoneConfig(CZONE_SEED), log }: CZoneOptions) {
    this.mode = mode;
    this.config = config;
    this.log = log ?? (message => console.log(`CZone: ${message}`));
  }

  accepts(pgn: 65280 | 127502, source?: number) {
    if (this.config.modes[this.mode].accepts.includes(pgn)) return true;
    this.log(`Ignored ${pgn} from ${source ?? "client"}: ${this.mode} mode does not accept it`);
    return false;
  }

  reports(pgn: 65284 | 127501) {
    return this.config.modes[this.mode].reports.includes(pgn);
  }

  onChannel(channel: number) {
    return this.config.circuits.find(c => c.channel === channel);
  }

  /** Returns a completed on/off command, or nothing while a sequence is incomplete or invalid. */
  receive(source: number, data: number[], now = Date.now()): { circuit: CZoneCircuit; on: boolean } | undefined {
    this.log(`65280 from ${source} is outside the RAW gateway's allowed PGNs, so it is recorded as a violation. Expected for CZone testing; processing it.`);
    if (!this.accepts(65280, source)) return;
    const ignore = (reason: string) => void this.log(`Ignored 65280 from ${source} [${hex(data)}]: ${reason}`);
    if (data.length !== 8) return ignore(`expected 8 bytes, got ${data.length}`);
    if (data[0] !== SIGNATURE[0] || data[1] !== SIGNATURE[1]) return ignore("signature is not 27 99");
    if (data[7] !== 0x08) return ignore("last byte is not 08");
    const [, , idLow, idHigh, value, sender, op] = data as [number, number, number, number, number, number, number];
    const circuit = this.config.circuits.find(c => c.circuitId === (idLow | (idHigh << 8)));
    if (!circuit) return ignore(`unknown circuit ID ${hex([idLow, idHigh])}`);
    if (!KNOWN_OPERATIONS.has(op)) return ignore(`unknown operation ${hex(op)}`);
    if (value > 100) return ignore(`value ${value} is above 100`);

    this.expire(now);
    const key = this.config.sequenceKey
      .map(f => (f === "source" ? source : f === "circuitId" ? circuit.circuitId : sender))
      .join(":");
    const pending = this.pending.get(key);
    this.pending.delete(key);
    let ops = [...(pending?.ops ?? []), op];
    if (!this.candidates(ops).length) {
      if (!pending || !this.candidates([op]).length) return ignore(`wrong sequence order: ${hex(ops)}`);
      this.log(`Dropped incomplete sequence ${hex(pending.ops)} for ${circuit.name}: wrong order, ${hex(op)} starts a new one`);
      ops = [op];
    }
    const action = this.candidates(ops).find(a => OPERATIONS[a].length === ops.length);
    if (!action) {
      this.pending.set(key, { ops, at: pending && ops.length > 1 ? pending.at : now });
      return;
    }
    this.log(`${circuit.name} ${action} by 65280 from ${source}, sender ${sender}`);
    return { circuit, on: action === "on" };
  }

  /** 65284 lines for the given modules (all by default), from the bank's channel values. */
  status(channels: Record<number, number>, src: number, date: Date, modules?: Iterable<number>): string[] {
    if (!this.reports(65284)) return [];
    const wanted = modules ? new Set(modules) : undefined;
    return this.config.modules.filter(m => !wanted || wanted.has(m.module)).map(({ module, otherBits }) => {
      const bitmap = this.config.circuits.reduce(
        (bits, c) => (c.statusModule === module && channels[c.channel] === 1 ? bits | (1 << c.statusBit) : bits),
        otherBits,
      ) >>> 0;
      const bytes = [...SIGNATURE, module, this.config.statusByte,
        bitmap & 0xff, (bitmap >>> 8) & 0xff, (bitmap >>> 16) & 0xff, bitmap >>> 24];
      return formatYdwgLine(6, 65284, src, bytes, "R", 255, date);
    });
  }

  /** Status modules whose circuits differ between two channel sets. */
  changedModules(before: Record<number, number>, after: Record<number, number>): Set<number> {
    return new Set(this.config.circuits
      .filter(c => (before[c.channel] === 1) !== (after[c.channel] === 1))
      .map(c => c.statusModule));
  }

  expire(now: number) {
    for (const [key, { ops, at }] of this.pending) {
      if (now - at < this.config.sequenceTimeoutMs) continue;
      this.pending.delete(key);
      this.log(`Dropped incomplete sequence ${hex(ops)} (${key}) after ${this.config.sequenceTimeoutMs} ms`);
    }
  }

  private candidates(ops: number[]): Action[] {
    return ACTIONS.filter(a => ops.length <= OPERATIONS[a].length && ops.every((op, i) => OPERATIONS[a][i] === op));
  }
}
