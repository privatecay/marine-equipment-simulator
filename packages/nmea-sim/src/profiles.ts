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
  /** Installer label, sent as 126998 Installation Description #1. */
  label?: string;
  /** Switch channel names by reading key (ch1…), sent as 130060 labels. */
  channelLabels?: Record<string, string>;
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

export const PGN_NAMES: Record<number, string> = {
  60928: "ISO Address Claim",
  61184: "Proprietary, Addressed (Victron VREG)",
  65284: "CZone Switch Status",
  126996: "Product Information",
  126998: "Configuration Information",
  127488: "Engine Parameters, Rapid Update",
  127489: "Engine Parameters, Dynamic",
  127501: "Binary Switch Bank Status",
  127505: "Fluid Level",
  127506: "DC Detailed Status",
  127508: "Battery Status",
  128259: "Speed",
  128267: "Water Depth",
  129026: "COG & SOG, Rapid Update",
  129284: "Navigation Data",
  130060: "Label",
  130306: "Wind Data",
  130312: "Temperature",
};

/** Which PGN carries which reading or identity field of a device. */
export interface PgnUse {
  pgn: number;
  name: string;
  /** Reading keys, or the device properties modelId, serialCode, manufacturerCode, uniqueNumber, label, channelLabels. */
  fields: string[];
  /** device: at the device's period. request: when asked, and when the data changes. labels: at the label period and when asked. */
  schedule: "device" | "request" | "labels";
  /** Added to the device's first instance. Absent when the PGN has no instance field. */
  instanceOffset?: number;
  note?: string;
}

const DC_TYPES = ["Battery", "Alternator", "Converter", "Solar cell", "Wind generator"];

// Mirrors frames() in bus.ts; a test keeps the two in step.
const READINGS: Record<string, Array<[number, string[], { instanced?: boolean; note?: string }?]>> = {
  switch: [[127501, [], { instanced: true }]],
  battery: [[127508, ["voltage", "current", "temperature"], { instanced: true }]],
  tank: [[127505, ["fluid", "level", "capacity"], { instanced: true }]],
  multisensor: [[128267, ["depth"]], [130312, ["temperature"], { instanced: true }], [128259, ["speed"]]],
  wind: [[130306, ["wind", "angle"], { note: "Apparent wind" }]],
  environment: [[128267, ["depth"]], [130306, ["wind", "angle"], { note: "Apparent wind" }]],
  engine: [[127488, ["rpm"], { instanced: true }], [127489, ["oil", "voltage", "fuelRate", "load"], { instanced: true }]],
  navigation: [
    [129026, ["course", "speed"]],
    [129284, ["distance", "bearing"], { note: "Closing velocity is derived from speed, course and bearing" }],
  ],
};
/** The YDEG-04, translating the Hyundai SeasAll S270's engine CAN to NMEA 2000. */
export const ENGINE_GATEWAY = "yacht-devices-ydeg-04";
READINGS[ENGINE_GATEWAY] = READINGS.engine!;
/** Safiery STAR-Power: Victron VE.Can digital switching registers, not standard switch bank PGNs. */
export const DIGITAL_SWITCH = "safiery-star-power";
READINGS[DIGITAL_SWITCH] = [[61184, [], {
  note: "VREG 0xDF07 status and 0xDF08 on/off and dimming per channel; also sent on change and on request",
}]];

/** Readings that are switch channels, and so can be named. */
export const isChannel = (key: string) => /^ch\d+$/.test(key);

function pgnUses(role: string, { fields, dcChannels }: Pick<Simulation, "fields" | "dcChannels">): PgnUse[] {
  const use = (pgn: number, keys: string[], schedule: PgnUse["schedule"], extra: Partial<PgnUse> = {}): PgnUse =>
    ({ pgn, name: PGN_NAMES[pgn]!, fields: keys, schedule, ...extra });
  const readings = dcChannels
    ? dcChannels.flatMap(({ voltage, current, dcType }, instanceOffset) => [
      ...(dcType === undefined ? [] : [use(127506, [], "device", { instanceOffset, note: `DC type: ${DC_TYPES[dcType]}` })]),
      use(127508, [voltage, current], "device", { instanceOffset }),
    ])
    : READINGS[role]!.map(([pgn, keys, { instanced, note } = {}]) => use(pgn,
      role === "switch" || role === DIGITAL_SWITCH ? Object.keys(fields) : keys.filter(key => key in fields), "device",
      { ...(instanced && { instanceOffset: 0 }), ...(note && { note }) }));
  return [
    ...readings,
    use(60928, ["manufacturerCode", "uniqueNumber"], "request", { note: "Also sent when a client connects" }),
    use(126996, ["modelId", "serialCode"], "request"),
    use(126998, ["label"], "request", { note: "Installation Description #1" }),
    ...(role === "switch" ? [use(130060, ["channelLabels"], "labels", { note: "One label per named channel of 127501" })] : []),
    ...(role === DIGITAL_SWITCH
      ? [use(130060, ["channelLabels"], "labels", { note: "Custom name per named channel; channel index as hardware channel ID" })]
      : []),
  ];
}

type Profile = Omit<Simulation, "defaults"> & { template: Device; pgns: PgnUse[] };

// The catalog defines the product. These synthetic identities belong to the lab.
function profile(role: string, src: number, uniqueNumber: number, serialCode = "LAB-" + src): Profile {
  const { defaults, ...definition } = simulations[role]!;
  return {
    ...definition,
    pgns: pgnUses(role, definition),
    template: { ...structuredClone(defaults), role, src, uniqueNumber, serialCode, instance: 0,
      periodMs: definition.dcChannels ? 1500 : role === DIGITAL_SWITCH ? 5000 : 1000, online: true },
  };
}

const environmentFields = {
  depth: { ...simulations.multisensor!.fields.depth!, max: 11000 },
  ...simulations.wind!.fields,
};

export const profiles: Record<string, Profile> = {
  switch: profile("switch", 43, 100421),
  battery: profile("battery", 21, 204812),
  navigation: profile("navigation", 51, 309115),
  multisensor: profile("multisensor", 65, 401990, "AIR-401990"),
  wind: profile("wind", 70, 401995, "AIR-401995"),
  engine: profile("engine", 66, 401991),
  [ENGINE_GATEWAY]: profile(ENGINE_GATEWAY, 66, 402270),
  tank: profile("tank", 67, 401992),
  "victron-energy-smartsolar-mppt-100-30": profile("victron-energy-smartsolar-mppt-100-30", 72, 204820),
  "victron-energy-orion-xs-12-12-50": profile("victron-energy-orion-xs-12-12-50", 73, 204821),
  "victron-energy-smart-ip43-12-30-3-120-240v": profile("victron-energy-smart-ip43-12-30-3-120-240v", 74, 204822),
  [DIGITAL_SWITCH]: profile(DIGITAL_SWITCH, 75, 300101, "STAR-75"),
  // Compatibility only: the original synthetic paired device is not a catalog model.
  environment: {
    template: {
      ...profile("multisensor", 65, 401990, "AIR-401990").template,
      role: "environment", modelId: "DST810 + 220WX", values: { depth: 4.8, wind: 4.2, angle: 37 },
    },
    fields: environmentFields,
    pgns: pgnUses("environment", { fields: environmentFields }),
    deviceClass: 60, deviceFunction: 130, productCode: 404, instanceGroup: "environment",
  },
};

export const LABEL_LIMITS = { label: 70, channelLabel: 32 };

export function hasChannelLabels(role: string) {
  return profiles[role]?.pgns.some(use => use.pgn === 130060) ?? false;
}

export const circuits = Object.values(profiles.switch!.fields).map(field => field.label);

export function defaultConfig(): BusConfig {
  const devices = Object.values(profiles)
    .filter(({ template, dcChannels }) => !dcChannels && !["environment", "engine", DIGITAL_SWITCH].includes(template.role))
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

// The S270 engine isn't on NMEA 2000; its YDEG-04 gateway is. Saved boats and exports still name the engine.
const RETIRED: Record<string, { role: string; modelId: string }> = {
  s270: { role: ENGINE_GATEWAY, modelId: "Hyundai SeasAll S270" },
};

// Readings a profile gained after boats were saved, e.g. Control 1 outputs 15 and 16.
function missingReadings(d: Device) {
  const profile = Object.hasOwn(profiles, d?.role) ? profiles[d.role] : undefined;
  if (!profile || !d.values || typeof d.values !== "object") return [];
  return Object.keys(profile.fields).filter(key => !Object.hasOwn(d.values, key));
}

/**
 * Moves devices on retired profiles to their replacement and adds readings a profile has gained,
 * keeping address, instance, saved readings and labels.
 */
export function upgradeConfig(config: BusConfig): BusConfig {
  if (!Array.isArray(config?.devices)) return config;
  const upgrade = (device: Device) => {
    const retired = Object.hasOwn(RETIRED, device?.role) ? RETIRED[device.role]! : undefined;
    const d = retired ? {
      ...device, role: retired.role,
      modelId: device.modelId === retired.modelId ? profiles[retired.role]!.template.modelId : device.modelId,
    } : device;
    const missing = missingReadings(d);
    if (!missing.length) return d;
    const defaults = profiles[d.role]!.template.values;
    return { ...d, values: { ...d.values, ...Object.fromEntries(missing.map(key => [key, defaults[key]!])) } };
  };
  const devices = config.devices.map(upgrade);
  return devices.every((d, i) => d === config.devices[i]) ? config : { ...config, devices };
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
    const optional = hasChannelLabels(d.role) ? ["label", "channelLabels"] : ["label"];
    if (Object.keys(d).some(key => !Object.hasOwn(template, key) && !optional.includes(key))) {
      throw new Error("Unknown device property");
    }
    const text = (value: unknown, max: number) =>
      typeof value === "string" && value === value.trim() && value.length > 0 && value.length <= max && /^[ -~]+$/.test(value);
    if (d.label !== undefined && !text(d.label, LABEL_LIMITS.label)) {
      throw new Error(`Installer label must be 1–${LABEL_LIMITS.label} printable ASCII characters.`);
    }
    if (d.channelLabels !== undefined) {
      const labels = d.channelLabels;
      if (!labels || typeof labels !== "object" || Array.isArray(labels) || Object.entries(labels)
        .some(([key, value]) => !Object.hasOwn(fields, key) || !isChannel(key) || !text(value, LABEL_LIMITS.channelLabel))) {
        throw new Error(`Channel labels must be 1–${LABEL_LIMITS.channelLabel} printable ASCII characters.`);
      }
    }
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
