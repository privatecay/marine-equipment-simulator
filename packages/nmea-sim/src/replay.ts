// The generic player for library simulations that list `nodes` and their messages. Everything a
// device sends comes from that data; this file only knows how to frame it.
import { toPgn } from "@canboat/canboatjs";
import { getPgn } from "@canboat/canboatjs/dist/pgns.js";
import type { Simulation } from "@privatecay/marine-equipment-library";
import { encodeBam, encodeFastPacket, formatYdwgLine } from "./codec.js";

/** Copies a reading into a canboat field: `reading * scale + offset`. A string is the reading key, unscaled. */
export type ReplayBinding = string | { value: string; scale?: number; offset?: number };

export interface ReplayMessage {
  /** Carried PGN, never the ISO transport PGNs. */
  pgn: number;
  /** Observed interval. */
  periodMs: number;
  priority: number;
  transport?: "bam";
  /** canboatjs camelCase fields; "$instance" and "$sid" are substituted. */
  fields?: Record<string, unknown>;
  bind?: Record<string, ReplayBinding>;
  /** Literal payload in hex, instead of fields. */
  data?: string;
}

export interface ReplayNode {
  modelId: string;
  deviceClass: number;
  deviceFunction: number;
  softwareVersion: string;
  modelVersion?: string;
  messages: ReplayMessage[];
}

// Declared here so the engine also builds against a library release without replay data.
export type Definition = Omit<Simulation, "nodes" | "switchBank"> & { nodes?: ReplayNode[]; switchBank?: boolean };

// Commands, requests, acknowledgements, transport framing, and identity the engine answers itself.
const NEVER_REPLAYED = new Set([59392, 59904, 60160, 60416, 60928, 65280, 65281, 126208, 126720, 126996, 126998,
  127502, 130846, 130847, 130850, 130851]);

export function checkNodes(role: string, nodes: ReplayNode[]) {
  for (const { pgn, periodMs } of nodes.flatMap(node => node.messages)) {
    if (NEVER_REPLAYED.has(pgn)) throw new Error(`${role}: PGN ${pgn} must not be replayed on a timer`);
    if (!(periodMs > 0)) throw new Error(`${role}: PGN ${pgn} needs a period`);
  }
}

export const bindingKey = (binding: ReplayBinding) => typeof binding === "string" ? binding : binding.value;

/** Single CAN frame or NMEA 2000 fast packet. BAM is chosen by the message itself. */
export function isFastPacket(pgn: number, length: number) {
  if (length > 8 || pgn >= 130816) return true; // 130816–131071 is proprietary fast packet.
  if (pgn >= 65280 && pgn <= 65535) return false; // Proprietary single frame.
  return getPgn(pgn)?.[0]?.Type === "Fast";
}

export interface ReplayContext {
  instance: number;
  sid: number;
  values: Record<string, number>;
}

function substitute(value: unknown, context: ReplayContext): unknown {
  if (value === "$instance") return context.instance;
  if (value === "$sid") return context.sid;
  if (Array.isArray(value)) return value.map(item => substitute(item, context));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitute(item, context)]));
}

export function replayPayload({ pgn, fields, bind, data }: ReplayMessage, context: ReplayContext): number[] {
  if (data !== undefined) return Array.from(Buffer.from(data, "hex"));
  const resolved = substitute(fields, context) as Record<string, unknown>;
  for (const [field, binding] of Object.entries(bind ?? {})) {
    const { value, scale = 1, offset = 0 } = typeof binding === "string" ? { value: binding } : binding;
    const result = context.values[value]! * scale + offset;
    // 92 °C + 273.15 lands just under a half step; nudge so canboat rounds it as written.
    resolved[field] = Number.isInteger(result) ? result : result * (1 + 1e-12);
  }
  const bytes = toPgn({ pgn, fields: resolved as Record<string, number> });
  if (!bytes) throw new Error(`No canboat encoder for PGN ${pgn}`);
  return Array.from(bytes);
}

/** RAW lines for one message. `sequence` is only consumed by fast packets. */
export function replayFrames(
  message: ReplayMessage, src: number, context: ReplayContext, sequence: () => number, date: Date,
): string[] {
  const { pgn, priority, transport } = message;
  const bytes = replayPayload(message, context);
  if (transport === "bam") return encodeBam(priority, pgn, src, bytes, date);
  if (isFastPacket(pgn, bytes.length)) return encodeFastPacket(priority, pgn, src, bytes, sequence(), date);
  return [formatYdwgLine(priority, pgn, src, bytes, "R", 255, date)];
}
