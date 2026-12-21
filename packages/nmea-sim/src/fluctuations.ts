import { profiles, type Device } from "./profiles.js";

// Amplitudes are in the editor's units. Unlisted fields (switches, tank type,
// capacity, etc.) are settings, not noisy measurements.
const motion: Record<string, [amplitude: number, seconds: number]> = {
  voltage: [0.04, 19],
  current: [0.6, 13],
  temperature: [0.2, 89],
  depth: [0.16, 11],
  speed: [0.3, 23],
  course: [1.8, 29],
  bearing: [0.4, 43],
  wind: [0.7, 17],
  angle: [6, 21],
  rpm: [55, 23],
  fuelRate: [1.2, 23],
  load: [3, 23],
  oil: [0.6, 97],
  level: [0.8, 37],
};

/** Sample around the saved values, independent of polling, frame count and transmission rate. */
export function fluctuatingValues(device: Device, elapsedMs: number): Device["values"] {
  const values = { ...device.values };
  const fields = profiles[device.role]!.fields;
  for (const [key, base] of Object.entries(device.values)) {
    const spec = motion[key];
    if (!spec) continue;
    const [amplitude, seconds] = spec;
    const { min, max, step } = fields[key]!;
    const direction = key === "course" || key === "bearing" || key === "angle";
    // Keep stopped machinery, calm conditions and empty/full tanks at their set points.
    if (!direction && (base === min || base === max || (key === "current" && base === 0))) continue;

    // Speeds and engine revs share a swell; the smaller ripple is local to each sensor.
    const phase = device.src * 2.4;
    const t = (elapsedMs / 1000) * (2 * Math.PI / seconds);
    const propulsion = key === "speed" || key === "rpm" || key === "fuelRate" || key === "load";
    const swell = Math.sin(t + (propulsion ? 0 : phase));
    const offset = amplitude * (0.75 * swell + 0.25 * Math.sin(t * 2.37 + phase));
    const scale = Math.round(1 / step);
    const sample = Math.round((base + offset) * scale);
    values[key] = direction
      ? ((sample + 360 * scale) % (360 * scale)) / scale
      : Math.max(min, Math.min(max, sample / scale));
  }
  if (device.role === "s270" && values.rpm === 0) values.fuelRate = values.load = 0;
  return values;
}
