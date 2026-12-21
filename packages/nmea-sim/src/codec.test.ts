import { readFileSync } from "node:fs";
import { FromPgn } from "@canboat/canboatjs";
import { describe, expect, it } from "vitest";
import {
  buildCanId,
  encode60928,
  encode126996Payload,
  encode127488,
  encode127489Payload,
  encode127501,
  encode127505,
  encode127508,
  encode128267,
  encode129026,
  encode129284Payload,
  encode130306,
  encodeFastPacket,
  formatTimestamp,
  formatYdwgLine,
  parseCanId,
  parseYdwgLine,
} from "./codec.js";

const now = new Date("2026-12-19T21:04:03.007-06:00");

function decode(pgn: number, bytes: number[]) {
  const parser = new FromPgn({ returnNulls: false, useCamel: false, resolveEnums: true, format: -1 });
  const lines = bytes.length > 8
    ? encodeFastPacket(3, pgn, 0xb3, bytes, 7, now)
    : [formatYdwgLine(3, pgn, 0xb3, bytes, "R", 255, now)];
  for (const line of lines.slice(0, -1)) expect(parser.parseString(line)).toBeUndefined();
  const message = parser.parseString(lines.at(-1)!);
  expect(message).toMatchObject({ pgn, prio: 3, src: 0xb3, dst: 255, time: "03:04:03.007" });
  return message!.fields;
}

describe("YDWG RAW", () => {
  it("preserves addressed requests, source zero and 24-hour UTC timestamps", () => {
    const date = new Date("2026-01-01T21:04:03.007Z");
    expect(formatTimestamp(date)).toBe("21:04:03.007");
    const line = formatYdwgLine(6, 59904, 0, Uint8Array.of(0, 238, 0), "T", 43, date);
    expect(line).toBe("21:04:03.007 T 18EA2B00 00 EE 00");
    const request = { canId: 0x18ea2b00, pgn: 59904, src: 0, dst: 43, prio: 6, data: [0, 238, 0] };
    expect(parseYdwgLine(line)).toEqual({ ...request, dir: "T" });
    expect(parseYdwgLine(line.replace(" T ", " R "))).toEqual({ ...request, dir: "R" });
    expect(parseYdwgLine(" 18ea2b00  00\tee 00\r\n")).toEqual({ ...request, dir: "T" });
    expect(parseYdwgLine("18EA2B 00 EE 00")).toEqual({ ...request, dir: "T", canId: 0x18ea2bff, src: 255 });
  });

  it("treats PDU2's low byte as part of the PGN, not the destination", () => {
    expect(buildCanId(3, 127502, 14, 42)).toBe(0x0df20e0e);
    expect(parseCanId(0x0df20e0e)).toEqual({ prio: 3, pgn: 127502, src: 14, dst: 255 });
    expect(parseYdwgLine("0DF20E0E 00 FC FF FF FF FF FF FF")).toMatchObject({
      dir: "T", pgn: 127502, src: 14, data: [0, 252, 255, 255, 255, 255, 255, 255],
    });
  });

  it.each([
    "", "18EAFF0E", "18EAFF0E 0", "18EAFF0E 000", "18EAFF0E 0G", "18EAFF0E -1",
    "18EAFF0E 00\nEE 00", "18EAFF0E 00 01 02 03 04 05 06 07 08", "18EAFF0G 00",
    "18EAFF0 00", "20000000 00", "nonsense R 18EAFF0E 00", "24:00:00.000 R 18EAFF0E 00",
    "01:60:00.000 R 18EAFF0E 00", "01:02:60.000 R 18EAFF0E 00", "01:02:03.1 R 18EAFF0E 00",
    "01:02:03.000 X 18EAFF0E 00", "01:02:03.000 R 18EAFF0E", "01:02:03.000 R 18EAFF0E GG",
  ])("rejects malformed input %j", (line) => {
    expect(parseYdwgLine(line)).toBeNull();
  });

  it("uses only the supplied three-bit sequence and five-bit frame index", () => {
    const bytes = [0, 1, 2, 3, 4, 5, 6, 7, 8];
    expect(encodeFastPacket(2, 127489, 0xb3, bytes, 7, now)).toEqual([
      "03:04:03.007 R 09F201B3 E0 09 00 01 02 03 04 05",
      "03:04:03.007 R 09F201B3 E1 06 07 08 FF FF FF FF",
    ]);
    expect(encodeFastPacket(2, 127489, 0xb3, bytes, 8, now)).toEqual(
      encodeFastPacket(2, 127489, 0xb3, bytes, 0, now),
    );
    const max = encodeFastPacket(2, 127489, 0xb3, Array(223).fill(0), 7, now);
    expect(max).toHaveLength(32);
    expect(max.at(-1)).toBe("03:04:03.007 R 09F201B3 FF 00 00 00 00 00 00 00");
    expect(() => encodeFastPacket(2, 127489, 0xb3, Array(224).fill(0))).toThrow(RangeError);
  });
});

describe("capture compatibility", () => {
  it("matches the anchored capture's claim, 20 product frames and first sensor readings", () => {
    const fixture = new URL("../test/anchored-sample.ydraw", import.meta.url);
    const lines = readFileSync(fixture, "utf8").split(/\r?\n/);
    const date = new Date("2026-12-17T07:15:00.000Z");
    const claim = encode60928({ uniqueNumber: 100421, manufacturerCode: 295, deviceFunction: 130, deviceClass: 30 });
    expect(lines).toContain(formatYdwgLine(6, 60928, 43, claim, "R", 255, date));
    const product = encode126996Payload({
      productCode: 101, modelId: "CZone Control 1", softwareVersion: "2.4.1", modelVersion: "Rev B", serialCode: "CZ-00100421",
    });
    date.setUTCMilliseconds(150);
    expect(encodeFastPacket(6, 126996, 43, product, 0, date)).toEqual(
      lines.filter((line) => line.startsWith("07:15:00.150 R 19F0142B ")),
    );
    date.setUTCSeconds(1);
    const frame = (prio: number, pgn: number, src: number, bytes: number[]) =>
      formatYdwgLine(prio, pgn, src, bytes, "R", 255, date);
    const channels = { 1: 1, 2: 1, 3: 0, 4: 0, 5: 0, 6: 1, 7: 0, 8: 0, 9: 1, 10: 0, 11: 1, 12: 0, 13: 0, 14: 0 };
    expect(lines).toEqual(expect.arrayContaining([
      frame(3, 127501, 43, encode127501(0, channels)),
      frame(6, 127508, 21, encode127508(0, 12.75, -3.6, 25)),
      frame(6, 127508, 21, encode127508(1, 12.88, 0)),
      frame(3, 128267, 65, encode128267(4.85)),
      frame(6, 127505, 43, encode127505(0, 0, 74, 380)),
      frame(6, 127505, 43, encode127505(1, 1, 62, 260)),
      frame(6, 127505, 43, encode127505(2, 2, 28, 120)),
      frame(2, 130306, 65, encode130306(4.98, 0.65)),
    ]));
  });
});

describe("canboat round trips", () => {
  it("keeps user-selected NAME fields and prevents long product strings overwriting adjacent fields", () => {
    const name = encode60928({
      uniqueNumber: 0x123456, manufacturerCode: 1857, deviceInstance: 0xd5,
      deviceFunction: 145, deviceClass: 60, systemInstance: 9,
    });
    expect(name).toEqual([0x56, 0x34, 0x32, 0xe8, 0xd5, 0x91, 0x78, 0xc9]);
    expect(decode(60928, name)).toMatchObject({
      "Manufacturer Code": "Simrad", "Unique Number": 0x123456, "Device Instance Lower": 5,
      "Device Instance Upper": 26, "Device Function": 145, "Device Class": "Navigation",
      "System Instance": 9, "Industry Group": "Marine Industry", "Arbitrary address capable": "Yes",
    });
    const product = encode126996Payload({
      productCode: 4321, modelId: "A".repeat(40), softwareVersion: "v7", modelVersion: "Rev Z", serialCode: "custom-123",
    });
    expect(product).toHaveLength(134);
    expect(decode(126996, product)).toMatchObject({
      "NMEA 2000 Version": 2.1, "Product Code": 4321, "Model ID": "A".repeat(32),
      "Software Version Code": "v7", "Model Version": "Rev Z", "Model Serial Code": "custom-123",
      "Certification Level": "Level B", "Load Equivalency": 2,
    });
  });

  it("distinguishes off, on, error and unavailable across all 28 channels", () => {
    const switches = encode127501(3, { 0: 1, 1: 0, 2: 1, 3: 2, 4: 3, 28: 1, 29: 0 });
    expect(switches).toEqual([3, 0xe4, 255, 255, 255, 255, 255, 0x7f]);
    expect(decode(127501, switches)).toEqual({
      Instance: 3, Indicator1: "Off", Indicator2: "On", Indicator3: 2, Indicator28: "On",
    });
  });

  it("keeps signed current and depth offset, kelvin, tank percent and litres", () => {
    expect(decode(127508, encode127508(239, 13.12, -12.4, -5, 0))).toEqual({
      Instance: 239, Voltage: 13.12, Current: -12.4, Temperature: 268.15, SID: 0,
    });
    expect(decode(128267, encode128267(10.31, -1.23, 27))).toEqual({ SID: 27, Depth: 10.31, Offset: -1.23 });
    expect(decode(127505, encode127505(3, 1, 57.124, 121.5))).toEqual({
      Instance: 3, Type: "Water", Level: 57.124, Capacity: 121.5,
    });
  });

  it("keeps m/s and enum references and wraps radians", () => {
    expect(decode(130306, encode130306(3.81, 2 * Math.PI + 0.12, 2, 45))).toMatchObject({
      SID: 45, "Wind Speed": 3.81, "Wind Angle": 0.12, Reference: "Apparent",
    });
    expect(decode(129026, encode129026(-0.4, 3.8, 1, 42))).toEqual({
      SID: 42, "COG Reference": "Magnetic", COG: 5.8832, SOG: 3.8,
    });
  });

  it("uses rpm, pascals and kelvin without inventing trim, alternator readings or faults", () => {
    expect(encode127488(0, 0)).toEqual([0, 0, 0, 255, 255, 127, 255, 255]);
    // The wire carries quarter-rpm steps, though FromPgn 3.20 rounds to one decimal.
    const rapid = encode127488(1, 2450.25);
    expect(rapid.slice(1, 3)).toEqual([0x49, 0x26]); // 9801 quarter-rpm
    expect(decode(127488, rapid)).toEqual({ Instance: "Dual Engine Starboard", Speed: 2450.3 });
    const status = { Instance: "Dual Engine Starboard", "Discrete Status 1": [], "Discrete Status 2": [] };
    expect(decode(127489, encode127489Payload({ instance: 1 }))).toEqual(status);
    const engine = encode127489Payload({ instance: 1, oilPressurePa: 420000, oilTempC: 90, coolantTempC: 82 });
    expect(engine).toHaveLength(26);
    expect(decode(127489, engine)).toEqual({
      ...status, "Oil pressure": 420000, "Oil temperature": 363.2, Temperature: 355.15,
    });
  });

  it("encodes UTC ETA across midnight, independent bearings, coordinates and negative VMG", () => {
    const navigation = encode129284Payload({
      sid: 7, distanceToWaypointM: 1200.5, bearingRef: 1, calculationType: 0,
      bearingOriginToDestRad: 1.2, bearingPositionToDestRad: -0.4,
      etaDate: new Date("2026-12-19T23:59:59.987-06:00"), originWaypointNumber: 0, destinationWaypointNumber: 70000,
      destLatDeg: 24.5551, destLonDeg: -81.78, waypointClosingVelocityMs: -2.5,
    });
    expect(navigation).toHaveLength(34);
    expect(decode(129284, navigation)).toEqual({
      SID: 7, "Distance to Waypoint": 1200.5, "Course/Bearing reference": "Magnetic",
      "Perpendicular Crossed": "No", "Arrival Circle Entered": "No", "Calculation Type": "Great Circle",
      "ETA Time": "05:59:59.98700", "ETA Date": "2026.12.20",
      "Bearing, Origin to Destination Waypoint": 1.2, "Bearing, Position to Destination Waypoint": 5.8832,
      "Origin Waypoint Number": 0, "Destination Waypoint Number": 70000,
      "Destination Latitude": 24.5551, "Destination Longitude": -81.78, "Waypoint Closing Velocity": -2.5,
    });
  });

  it("omits unavailable ETA, coordinates and closing velocity without losing zero values", () => {
    const navigation = encode129284Payload({ distanceToWaypointM: 0, bearingPositionToDestRad: 0 });
    expect(decode(129284, navigation)).toEqual({
      SID: 1, "Distance to Waypoint": 0, "Course/Bearing reference": "True",
      "Perpendicular Crossed": "No", "Arrival Circle Entered": "No", "Calculation Type": "Rhumbline",
      "Bearing, Origin to Destination Waypoint": 0, "Bearing, Position to Destination Waypoint": 0,
      "Origin Waypoint Number": 1, "Destination Waypoint Number": 2,
    });
  });
});
