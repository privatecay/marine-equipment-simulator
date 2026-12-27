import { formatYdwgLine } from "./codec.js";

// Victron "VE.Can registers - public" v24 (27-10-2026): 1.1 proprietary message format and
// 1.6 page 0xDF Digital Switching, which Venus OS uses for switching devices on VE.Can.
// Not stated there, so assumed here: channel indexes start at 0, and the device
// broadcasts channel status and control at a slow period as well as on change.

export const VREG_PGN = 61184;
/** Victron's manufacturer code 358 with industry group 4, sent little endian. All VREGs use it. */
const HEADER = [0x66, 0x99];
const PRIORITY = 7;

export const VREG = {
  request: 0x0001,
  ack: 0x0002,
  capabilities: 0xdf00,
  moduleState: 0xdf01,
  channelCount: 0xdf02,
  supportedTypes: 0xdf05,
  mode: 0xdf06,
  status: 0xdf07,
  control: 0xdf08,
} as const;

const PER_CHANNEL: number[] = [VREG.capabilities, VREG.supportedTypes, VREG.mode, VREG.status, VREG.control];
const READABLE: number[] = [VREG.moduleState, VREG.channelCount, ...PER_CHANNEL];

// 0xDF06 types and supported-type bits; 0xDF01 capability bit 4 announces 130060 channel labels.
const TYPE = { toggle: 1, dimming: 2 };
const SUPPORTS = { momentary: 1, toggle: 2, dimming: 4 };
const LABELS_ON_CHANNELS = 0x10;
const NACK = { invalidRequest: 0x8000, commandNotSupported: 0x8200 };

export interface SwitchChannel {
  /** 0-based register index. */
  index: number;
  on: boolean;
  /** Dimming level 0–100 %, or undefined for an on/off channel. */
  level?: number;
}

export interface VregChange {
  index: number;
  on?: boolean;
  level?: number;
}

function line(src: number, dst: number, register: number, data: number[], date: Date) {
  const bytes = [...HEADER, register & 0xff, register >> 8, ...data];
  while (bytes.length < 8) bytes.push(0);
  return formatYdwgLine(PRIORITY, VREG_PGN, src, bytes, "R", dst, date);
}

function payload(register: number, channel: SwitchChannel | undefined, count: number): number[] {
  if (register === VREG.moduleState) return [0, 0, LABELS_ON_CHANNELS, 0];
  if (register === VREG.channelCount) return [count];
  const { index, on, level } = channel!;
  const dimmable = level !== undefined;
  switch (register) {
    case VREG.capabilities: return [index, 0];
    case VREG.supportedTypes: return [index, 0, 0, 0];
    case VREG.mode:
      return [index, dimmable ? TYPE.dimming : TYPE.toggle, 0xff,
        SUPPORTS.momentary | SUPPORTS.toggle | (dimmable ? SUPPORTS.dimming : 0)];
    // 0x09 is port state + active; 0x00 is off.
    case VREG.status: return [index, on ? 0x09 : 0x00, 0, 0];
    case VREG.control: return [index, dimmable ? level! : 0xff, on ? 1 : 2, 0];
    default: throw new Error(`Unsupported VREG 0x${register.toString(16)}`);
  }
}

/** Broadcasts of the given registers, once per channel for per-channel registers. */
export function vregLines(src: number, channels: SwitchChannel[], registers: number[], date: Date): string[] {
  return registers.flatMap(register => PER_CHANNEL.includes(register)
    ? channels.map(channel => line(src, 0xff, register, payload(register, channel, channels.length), date))
    : [line(src, 0xff, register, payload(register, undefined, channels.length), date)]);
}

/** Channel status and control, the values Venus OS shows for each channel. */
export function channelState(src: number, channels: SwitchChannel[], date: Date) {
  return vregLines(src, channels, [VREG.status, VREG.control], date);
}

export type VregMessage =
  | { kind: "request"; registers: number[]; nack?: number }
  | { kind: "control"; change: VregChange }
  | { kind: "nack"; register: number; code: number };

/** Reads a VREG frame addressed to (or broadcast past) the device. Unknown frames return nothing. */
export function readVreg(data: number[], channelCount: number): VregMessage | undefined {
  if (data.length < 4 || data[0] !== HEADER[0] || data[1] !== HEADER[1]) return;
  const register = data[2]! | (data[3]! << 8);
  if (register === VREG.request) {
    const requested = (data[4] ?? 0) | ((data[5] ?? 0) << 8);
    const mask = (data[6] ?? 0xff) | ((data[7] ?? 0xff) << 8);
    const registers = READABLE.filter(r => (r & mask) === (requested & mask));
    return registers.length ? { kind: "request", registers } : { kind: "request", registers, nack: requested };
  }
  if (register !== VREG.control) return { kind: "nack", register, code: NACK.commandNotSupported };
  const [index, pwm, flags] = data.slice(4) as [number, number, number];
  if (index === undefined || index >= channelCount) return { kind: "nack", register, code: NACK.commandNotSupported };
  const state = (flags ?? 0) & 3;
  const change: VregChange = { index };
  if (state === 1 || state === 2) change.on = state === 1;
  if (pwm !== undefined && pwm <= 100) change.level = pwm;
  return { kind: "control", change };
}

/** A negative acknowledgement addressed to the requester. */
export function vregNack(src: number, dst: number, register: number, code = NACK.invalidRequest, date = new Date()) {
  return line(src, dst, VREG.ack, [register & 0xff, register >> 8, code & 0xff, code >> 8], date);
}
