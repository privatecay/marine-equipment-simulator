import { simulations, type Simulation } from "@privatecay/device-library";

export interface Device {
  role: string;
  modelId: string;
  serialCode: string;
  manufacturerCode: number;
  uniqueNumber: number;
  src: number;
  instance: number;
  periodMs: number;
  online: boolean;
  values: Record<string, number>;
}
export interface BusConfig {
  scenario: string;
  devices: Device[];
}

export const scenarios = {
  normal: "Manual readings",
  fluctuating: "Gentle fluctuations",
  "anchored-overnight": "Anchored · channels 1–2 on",
  "bedtime-exception": "Anchored · channels 1–4 on",
  "bilge-cycle": "Channel 7 cycling",
  "battery-sag": "Battery discharging",
  "bus-silent": "Silent bus",
};

type Profile = Omit<Simulation, "defaults"> & { template: Device };

// The catalog defines the product. These synthetic identities belong to the lab.
function profile(role: string, src: number, uniqueNumber: number, serialCode = "LAB-" + src): Profile {
  const { defaults, ...definition } = simulations[role]!;
  return {
    ...definition,
    template: { ...structuredClone(defaults), role, src, uniqueNumber, serialCode, instance: 0,
      periodMs: definition.dcChannels ? 1500 : 1000, online: true },
  };
}

export const profiles: Record<string, Profile> = {
  switch: profile("switch", 43, 100421),
  battery: profile("battery", 21, 204812),
  navigation: profile("navigation", 51, 309115),
  multisensor: profile("multisensor", 65, 401990, "AIR-401990"),
  wind: profile("wind", 70, 401995, "AIR-401995"),
  engine: profile("engine", 66, 401991),
  s270: profile("s270", 66, 402270),
  tank: profile("tank", 67, 401992),
  "victron-energy-smartsolar-mppt-100-30": profile("victron-energy-smartsolar-mppt-100-30", 72, 204820),
  "victron-energy-orion-xs-12-12-50": profile("victron-energy-orion-xs-12-12-50", 73, 204821),
  "victron-energy-smart-ip43-12-30-3-120-240v": profile("victron-energy-smart-ip43-12-30-3-120-240v", 74, 204822),
  // Compatibility only: the original synthetic paired device is not a catalog model.
  environment: {
    template: {
      ...profile("multisensor", 65, 401990, "AIR-401990").template,
      role: "environment", modelId: "DST810 + 220WX", values: { depth: 4.8, wind: 4.2, angle: 37 },
    },
    fields: {
      depth: { ...simulations.multisensor!.fields.depth!, max: 11000 },
      ...simulations.wind!.fields,
    },
    deviceClass: 60, deviceFunction: 130, productCode: 404, instanceGroup: "environment",
  },
};

export const circuits = Object.values(profiles.switch!.fields).map(field => field.label);

export function defaultConfig(): BusConfig {
  const devices = Object.values(profiles)
    .filter(({ template, dcChannels }) => !dcChannels && template.role !== "environment" && template.role !== "engine")
    .map(({ template }) => structuredClone(template));
  devices.push({ ...profiles.battery!.template, src: 22, instance: 1, serialCode: "LAB-22", uniqueNumber: 204813,
    values: { voltage: 12.88, current: 0, temperature: 24 } });
  for (const fluid of [1, 2]) {
    devices.push({ ...profiles.tank!.template, src: 67 + fluid, instance: fluid,
      serialCode: `TANK-${fluid + 1}`, uniqueNumber: 401992 + fluid,
      values: { fluid, level: fluid === 1 ? 62 : 28, capacity: fluid === 1 ? 260 : 120 } });
  }
  return { scenario: "normal", devices };
}

/** Split only the original factory pair, keeping the depth identity and all manual readings. */
export function splitFactoryInstruments(config: BusConfig): BusConfig {
  const original = profiles.environment!.template;
  const pair = config.devices.find(d => d.role === original.role && d.modelId === original.modelId &&
    d.manufacturerCode === original.manufacturerCode && d.uniqueNumber === original.uniqueNumber &&
    d.serialCode === original.serialCode && d.src === original.src && d.instance === original.instance);
  if (!pair || pair.values.depth! > profiles.multisensor!.fields.depth!.max ||
    config.devices.some(d => d.role === "multisensor" || d.role === "wind")) return config;

  const wind = structuredClone(profiles.wind!.template);
  if (config.devices.some(d => d.src === wind.src || d.serialCode === wind.serialCode ||
    (d.manufacturerCode === wind.manufacturerCode && d.uniqueNumber === wind.uniqueNumber))) return config;
  wind.periodMs = pair.periodMs;
  wind.online = pair.online;
  wind.values = { wind: pair.values.wind!, angle: pair.values.angle! };
  const sensor = structuredClone(profiles.multisensor!.template);
  sensor.periodMs = pair.periodMs;
  sensor.online = pair.online;
  sensor.values.depth = pair.values.depth!;
  return { ...config, devices: config.devices.flatMap(d => d === pair ? [sensor, wind] : [d]) };
}

function integer(value: number, min: number, max: number) {
  return Number.isInteger(value) && value >= min && value <= max;
}

export function validateConfig(config: BusConfig): void {
  if (!config || Object.keys(config).length !== 2 || typeof config.scenario !== "string" || !Object.hasOwn(scenarios, config.scenario)
    || !Array.isArray(config.devices) || config.devices.length > 252) {
    throw new Error("Invalid scenario or device list");
  }
  const used = new Set<string>();
  for (const d of config.devices) {
    if (!d || typeof d.role !== "string" || !Object.hasOwn(profiles, d.role)
      || typeof d.online !== "boolean" || !integer(d.src, 0, 251)
      || !integer(d.instance, 0, d.role === "tank" ? 13 : 252)
      || !integer(d.manufacturerCode, 1, 2046) || !integer(d.uniqueNumber, 1, 2097151)
      || !integer(d.periodMs, 100, 60000)
      || ![d.modelId, d.serialCode].every(v => typeof v === "string" && v.trim() && /^[ -~]{1,32}$/.test(v))) {
      throw new Error("Check device identity, period and address. Tank instances must be 0–13.");
    }
    const { fields, template, instanceGroup, dcChannels, totalCurrentLimit } = profiles[d.role]!;
    const count = dcChannels?.length ?? 1;
    if (d.instance + count > 253) throw new Error(`The ${count} data instances must fit within 0–252.`);
    const instances = Array.from({ length: count }, (_, i) => `${instanceGroup} instance ${d.instance + i}`);
    for (const key of [`address ${d.src}`, `identity ${d.manufacturerCode}:${d.uniqueNumber}`, ...instances]) {
      if (used.has(key)) throw new Error(`Duplicate ${key}`);
      used.add(key);
    }
    if (Object.keys(d).some(key => !Object.hasOwn(template, key))) throw new Error("Unknown device property");
    if (!d.values || Object.keys(d.values).length !== Object.keys(fields).length) throw new Error("Invalid readings");
    for (const [key, { label, min, max, step }] of Object.entries(fields)) {
      const v = d.values[key]!;
      if (!Number.isFinite(v) || v < min || v > max || Math.abs(v / step - Math.round(v / step)) > 1e-6) {
        throw new Error(`${label} must be ${min}–${max} in increments of ${step}`);
      }
    }
    if (dcChannels && totalCurrentLimit !== undefined) {
      const tenths = dcChannels.reduce((sum, channel) => sum + Math.round(d.values[channel.current]! * 10), 0);
      if (tenths > totalCurrentLimit * 10) throw new Error(`Combined output current cannot exceed ${totalCurrentLimit} A.`);
    }
  }
}
