import { toPgn } from "@canboat/canboatjs";

// canboat owns field layout, resolution, enum codes and signed/unsigned NA values.
// Keep RAW framing local: canboat's YDRAW helpers choose their own clock and sequence.
function payload(pgn: number, fields: Record<string, number | string | undefined>): number[] {
  const bytes = toPgn({ pgn, fields });
  if (!bytes) throw new Error(`No canboat encoder for PGN ${pgn}`);
  return Array.from(bytes);
}

export function formatTimestamp(date: Date = new Date()): string {
  return date.toISOString().slice(11, 23);
}

export function buildCanId(prio: number, pgn: number, src: number, dst: number = 0xff): number {
  // PDU1 carries the destination in place of the low PGN byte.
  const addressed = ((pgn >> 8) & 0xff) < 240;
  const id = addressed ? (pgn & 0x3ff00) | (dst & 0xff) : pgn & 0x3ffff;
  return ((prio & 7) << 26) | (id << 8) | (src & 0xff);
}

export function parseCanId(canId: number): { prio: number; pgn: number; src: number; dst: number } {
  const addressed = ((canId >> 16) & 0xff) < 240;
  return {
    prio: (canId >> 26) & 7,
    pgn: (canId >> 8) & (addressed ? 0x3ff00 : 0x3ffff),
    src: canId & 0xff,
    dst: addressed ? (canId >> 8) & 0xff : 0xff,
  };
}

export function formatYdwgLine(
  prio: number,
  pgn: number,
  src: number,
  data: Uint8Array | number[],
  dir: "R" | "T" = "R",
  dst: number = 0xff,
  date: Date = new Date(),
): string {
  if (data.length < 1 || data.length > 8) throw new RangeError("Expected 1–8 CAN data bytes");
  const id = buildCanId(prio, pgn, src, dst).toString(16).padStart(8, "0");
  const hex = Array.from(data, (b) => (b & 0xff).toString(16).padStart(2, "0")).join(" ");
  return `${formatTimestamp(date)} ${dir} ${id} ${hex}`.toUpperCase();
}

export function parseYdwgLine(line: string): {
  canId: number;
  pgn: number;
  src: number;
  dst: number;
  prio: number;
  dir: string;
  data: number[];
} | null {
  const parts = line.trim().split(/[ \t]+/);
  const timed = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}$/.test(parts[0]!);
  const dir = timed ? parts[1] : "T";
  if (dir !== "R" && dir !== "T") return null;
  let id = parts[timed ? 2 : 0];
  if (!id) return null;
  // A six-digit TX header leaves the source to the gateway. Mark it unknown.
  if (!timed && id.length === 6) id += "FF";
  if (!/^[01][0-9a-f]{7}$/i.test(id)) return null;
  const bytes = parts.slice(timed ? 3 : 1);
  if (bytes.length < 1 || bytes.length > 8 || !bytes.every((b) => /^[0-9a-f]{2}$/i.test(b))) return null;
  const canId = Number.parseInt(id, 16);
  return { canId, ...parseCanId(canId), dir, data: bytes.map((b) => Number.parseInt(b, 16)) };
}

export function encodeFastPacket(
  prio: number,
  pgn: number,
  src: number,
  payload: number[],
  seqCounter: number = 0,
  date: Date = new Date(),
): string[] {
  // Five frame-index bits allow six bytes in frame zero plus 31 seven-byte chunks.
  if (payload.length > 223) throw new RangeError("Fast packet exceeds 223 bytes");
  const seq = (seqCounter & 7) << 5;
  const lines: string[] = [];
  let offset = 0;
  do {
    const index = lines.length;
    const frame = index === 0 ? [seq, payload.length] : [seq | index];
    while (frame.length < 8) frame.push(payload[offset++] ?? 0xff);
    lines.push(formatYdwgLine(prio, pgn, src, frame, "R", 0xff, date));
  } while (offset < payload.length);
  return lines;
}

/**
 * ISO 11783 transport protocol, broadcast: one 60416 Broadcast Announce Message, then 60160 data
 * transfer frames of seven bytes. Sent back to back; J1939 paces them, RAW clients don't need it.
 */
export function encodeBam(
  prio: number,
  pgn: number,
  src: number,
  payload: number[],
  date: Date = new Date(),
): string[] {
  if (payload.length < 9 || payload.length > 1785) throw new RangeError("BAM carries 9–1785 bytes");
  const packets = Math.ceil(payload.length / 7);
  const announce = [32, payload.length & 0xff, payload.length >> 8, packets, 0xff,
    pgn & 0xff, (pgn >> 8) & 0xff, (pgn >> 16) & 0xff];
  return [
    formatYdwgLine(prio, 60416, src, announce, "R", 0xff, date),
    ...Array.from({ length: packets }, (_, i) => {
      const frame = [i + 1, ...payload.slice(i * 7, i * 7 + 7)];
      while (frame.length < 8) frame.push(0xff);
      return formatYdwgLine(prio, 60160, src, frame, "R", 0xff, date);
    }),
  ];
}

export function encode60928(opts: {
  uniqueNumber: number;
  manufacturerCode: number;
  deviceInstance?: number;
  deviceFunction: number;
  deviceClass: number;
  systemInstance?: number;
  industryGroup?: number;
}): number[] {
  const instance = opts.deviceInstance ?? 0;
  return payload(60928, {
    uniqueNumber: opts.uniqueNumber,
    manufacturerCode: opts.manufacturerCode,
    deviceInstanceLower: instance & 7,
    deviceInstanceUpper: (instance >> 3) & 0x1f,
    deviceFunction: opts.deviceFunction,
    spare: 0,
    deviceClass: opts.deviceClass,
    systemInstance: opts.systemInstance ?? 0,
    industryGroup: opts.industryGroup ?? 4,
    arbitraryAddressCapable: 1,
  });
}

// canboat writes STRING_FIX verbatim, even beyond the field boundary. Limit each
// string independently and use the space padding found in the simulator captures.
function productString(value: string): string {
  return value.slice(0, 32).replace(/[^\x20-\x7e]/g, "?").padEnd(32, " ");
}

export function encode126996Payload(opts: {
  productCode: number;
  modelId: string;
  softwareVersion: string;
  modelVersion: string;
  serialCode: string;
}): number[] {
  return payload(126996, {
    nmea2000Version: 2.1,
    productCode: opts.productCode,
    modelId: productString(opts.modelId),
    softwareVersionCode: productString(opts.softwareVersion),
    modelVersion: productString(opts.modelVersion),
    modelSerialCode: productString(opts.serialCode),
    certificationLevel: 1,
    loadEquivalency: 2,
  });
}

export function encode127501(bankInstance: number, channels: Record<number, number>): number[] {
  const fields: Record<string, number> = { instance: bankInstance };
  for (let channel = 1; channel <= 28; channel++) {
    const state = channels[channel];
    if (state !== undefined) fields[`indicator${channel}`] = state & 3;
  }
  return payload(127501, fields);
}

/**
 * Label (130060) naming one field of another PGN's data, e.g. indicator N of 127501 bank B is
 * instance field 1 = B, parameter field N + 1. There is no secondary enumeration.
 */
export function encode130060Payload(opts: {
  hardwareChannelId: number;
  pgn: number;
  /** Omitted when the labelled data has no instance; sent as not available. */
  instanceField?: number;
  instance?: number;
  parameterField: number;
  label: string;
}): number[] {
  return payload(130060, {
    hardwareChannelId: opts.hardwareChannelId,
    pgn: opts.pgn,
    dataSourceInstanceFieldNumber: opts.instanceField,
    dataSourceInstanceValue: opts.instance,
    parameterFieldNumber: opts.parameterField,
    label: opts.label,
  });
}

/** The installer's label for the device goes in Installation Description #1. */
export function encode126998Payload(installationDescription1 = ""): number[] {
  return payload(126998, { installationDescription1, installationDescription2: "", manufacturerInformation: "" });
}

/** Only the DC source type is known. Don't manufacture SOC or remaining capacity. */
export function encode127506Payload(instance: number, dcType: number, sid: number): number[] {
  return payload(127506, { sid, instance, dcType });
}

export function encode127508(
  instance: number,
  voltageV: number,
  currentA: number,
  tempC: number | null = 24,
  sid: number = 1,
): number[] {
  return payload(127508, {
    instance, voltage: voltageV, current: currentA, temperature: tempC === null ? undefined : tempC + 273.15, sid,
  });
}

export function encode128267(depthM: number, offsetM: number = 0.4, sid: number = 1): number[] {
  return payload(128267, { sid, depth: depthM, offset: offsetM });
}

export function encode127505(instance: number, fluidType: number, levelPct: number, capacityL: number): number[] {
  return payload(127505, { instance, type: fluidType, level: levelPct, capacity: capacityL });
}

function angle(rad: number): number {
  const turn = 2 * Math.PI;
  return ((rad % turn) + turn) % turn;
}

export function encode130306(speedMs: number, angleRad: number, ref: number = 2, sid: number = 1): number[] {
  return payload(130306, {
    sid,
    windSpeed: speedMs,
    windAngle: angle(angleRad),
    reference: ref,
    reserved: 0x1fffe0, // Captures clear the five bits above reference, then pad with FF FF.
  });
}

export function encode127488(instance: number, rpm: number): number[] {
  // Signed Tilt/Trim is unavailable (7F); the legacy capture's FF decodes as -1%.
  return payload(127488, { instance, speed: rpm });
}

function clamp(value: number, max: number, min = 0): number {
  return Math.max(min, Math.min(max, value));
}

export function encode127489Payload(opts: {
  instance: number;
  oilPressurePa?: number;
  oilTempC?: number;
  coolantTempC?: number;
  fuelRateLph?: number;
  batteryVoltageV?: number;
  engineLoadPct?: number;
}): number[] {
  // Round half-tenths before canboat divides by 0.1 (363.15 / 0.1 is just below 3631.5).
  const oilK = opts.oilTempC === undefined ? undefined : Math.round((opts.oilTempC + 273.15) * 10) / 10;
  return payload(127489, {
    instance: opts.instance,
    oilPressure: opts.oilPressurePa === undefined ? undefined : clamp(opts.oilPressurePa, 0xfffc * 100),
    oilTemperature: oilK === undefined ? undefined : clamp(oilK, 0xfffc / 10),
    temperature: opts.coolantTempC === undefined ? undefined : clamp(opts.coolantTempC + 273.15, 0xfffc / 100),
    fuelRate: opts.fuelRateLph,
    alternatorPotential: opts.batteryVoltageV,
    engineLoad: opts.engineLoadPct,
  });
}

export function encode129026(
  cogRad: number,
  sogMs: number,
  cogRef: number = 0,
  sid: number = 1,
): number[] {
  return payload(129026, { sid, cogReference: cogRef, cog: angle(cogRad), sog: clamp(sogMs, 0xfffc / 100) });
}

export function encode129284Payload(opts: {
  sid?: number;
  distanceToWaypointM: number;
  bearingPositionToDestRad: number;
  bearingOriginToDestRad?: number;
  bearingRef?: number;
  calculationType?: number;
  etaDate?: Date;
  originWaypointNumber?: number;
  destinationWaypointNumber?: number;
  destLatDeg?: number;
  destLonDeg?: number;
  waypointClosingVelocityMs?: number;
}): number[] {
  const ms = opts.etaDate?.getTime();
  const dayMs = 86_400_000;
  const vmg = opts.waypointClosingVelocityMs;
  return payload(129284, {
    sid: opts.sid ?? 1,
    distanceToWaypoint: clamp(opts.distanceToWaypointM, 0xfffffffc / 100),
    courseBearingReference: opts.bearingRef ?? 0,
    perpendicularCrossed: 0,
    arrivalCircleEntered: 0,
    calculationType: opts.calculationType ?? 1,
    etaTime: ms === undefined ? undefined : (((ms % dayMs) + dayMs) % dayMs) / 1000,
    etaDate: ms === undefined ? undefined : clamp(Math.floor(ms / dayMs), 0xfffc),
    bearingOriginToDestinationWaypoint: angle(opts.bearingOriginToDestRad ?? opts.bearingPositionToDestRad),
    bearingPositionToDestinationWaypoint: angle(opts.bearingPositionToDestRad),
    originWaypointNumber: opts.originWaypointNumber ?? 1,
    destinationWaypointNumber: opts.destinationWaypointNumber ?? 2,
    destinationLatitude: opts.destLatDeg,
    destinationLongitude: opts.destLonDeg,
    waypointClosingVelocity: vmg === undefined ? undefined : clamp(vmg, 327.64, -327.68),
  });
}
