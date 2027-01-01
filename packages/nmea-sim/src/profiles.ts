import { simulations } from "@privatecay/marine-equipment-library";
import { bindingKey, checkNodes, type Definition, type ReplayNode } from "./replay.js";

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
/** A boat. Its measurements fluctuate gently around the saved readings, as a live bus does. */
export interface BusConfig {
  devices: Device[];
}

export const PGN_NAMES: Record<number, string> = {
  60928: "ISO Address Claim",
  61184: "Proprietary, Addressed (Victron VREG)",
  65284: "CZone Switch Status",
  65294: "CZone Proprietary 65294",
  65295: "CZone Proprietary 65295",
  65301: "CZone Proprietary 65301",
  65302: "CZone Proprietary 65302",
  65305: "Simnet Pilot Status",
  65341: "Simnet Autopilot Angle",
  65350: "Simnet Magnetic Field",
  126992: "System Time",
  126993: "Heartbeat",
  126996: "Product Information",
  126998: "Configuration Information",
  127237: "Heading/Track Control",
  127245: "Rudder",
  127250: "Vessel Heading",
  127251: "Rate of Turn",
  127252: "Heave",
  127257: "Attitude",
  127258: "Magnetic Variation",
  127488: "Engine Parameters, Rapid Update",
  127489: "Engine Parameters, Dynamic",
  127501: "Binary Switch Bank Status",
  127505: "Fluid Level",
  127506: "DC Detailed Status",
  127508: "Battery Status",
  128259: "Speed",
  128267: "Water Depth",
  128275: "Distance Log",
  129025: "Position, Rapid Update",
  129026: "COG & SOG, Rapid Update",
  129029: "GNSS Position Data",
  129283: "Cross Track Error",
  129284: "Navigation Data",
  129285: "Route & Waypoint Information",
  129539: "GNSS DOPs",
  129540: "GNSS Satellites in View",
  130060: "Label",
  130306: "Wind Data",
  130311: "Environmental Parameters",
  130312: "Temperature",
  130316: "Temperature, Extended Range",
  130820: "Fusion Status (proprietary)",
  130822: "Manufacturer Proprietary 130822",
  130829: "Manufacturer Proprietary 130829",
  130860: "Simnet Autopilot (proprietary)",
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
  /** Replayed messages only: the sending node, counted from the base address, and the observed intervals. */
  node?: number;
  periodsMs?: number[];
}

const DC_TYPES = ["Battery", "Alternator", "Converter", "Solar cell", "Wind generator"];

// Mirrors frames() in bus.ts for the devices without replay data; a test keeps the two in step.
const READINGS: Record<string, Array<[number, string[], { instanced?: boolean; note?: string }?]>> = {
  battery: [[127508, ["voltage", "current", "temperature"], { instanced: true }]],
  tank: [[127505, ["fluid", "level", "capacity"], { instanced: true }]],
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
// Only for a library release without replay data, whose gateway still has the ECU's readings.
READINGS[ENGINE_GATEWAY] = READINGS.engine!;

/** A stopped engine burns no fuel and carries no load, where the profile reports load. */
export function stopEngine(values: Device["values"]) {
  if (values.rpm !== 0) return;
  values.fuelRate = 0;
  if ("load" in values) values.load = 0;
}
/** Safiery STAR-Power: Victron VE.Can digital switching registers, not standard switch bank PGNs. */
export const DIGITAL_SWITCH = "safiery-star-power";
READINGS[DIGITAL_SWITCH] = [[61184, [], {
  note: "VREG 0xDF07 status and 0xDF08 on/off and dimming per channel; also sent on change and on request",
}]];

/** Readings that are switch channels, and so can be named. */
export const isChannel = (key: string) => /^ch\d+$/.test(key);

// One entry per node and PGN; variants of a PGN share it.
function replayUses(nodes: ReplayNode[]): PgnUse[] {
  return nodes.flatMap((node, i) => [...new Set(node.messages.map(m => m.pgn))].map(pgn => {
    const messages = node.messages.filter(m => m.pgn === pgn);
    const fields = [...new Set(messages.flatMap(m => Object.values(m.bind ?? {}).map(bindingKey)))];
    const notes = [
      ...(messages.length > 1 ? [`${messages.length} variants`] : []),
      ...(messages.some(m => m.transport === "bam") ? ["ISO transport (BAM)"] : []),
      ...(fields.length ? [] : ["Fixed content, as observed"]),
    ];
    return {
      pgn, name: PGN_NAMES[pgn] ?? `PGN ${pgn}`, fields, schedule: "device" as const, node: i,
      periodsMs: [...new Set(messages.map(m => m.periodMs))].sort((a, b) => a - b),
      ...(JSON.stringify(messages).includes('"$instance"') && { instanceOffset: 0 }),
      ...(notes.length && { note: notes.join(" · ") }),
    };
  }));
}

function pgnUses(role: string, { fields, dcChannels, nodes }: Pick<Definition, "fields" | "dcChannels" | "nodes">): PgnUse[] {
  const use = (pgn: number, keys: string[], schedule: PgnUse["schedule"], extra: Partial<PgnUse> = {}): PgnUse =>
    ({ pgn, name: PGN_NAMES[pgn]!, fields: keys, schedule, ...extra });
  const readings = nodes ? replayUses(nodes) : dcChannels
    ? dcChannels.flatMap(({ voltage, current, dcType }, instanceOffset) => [
      ...(dcType === undefined ? [] : [use(127506, [], "device", { instanceOffset, note: `DC type: ${DC_TYPES[dcType]}` })]),
      use(127508, [voltage, current], "device", { instanceOffset }),
    ])
    : READINGS[role]!.map(([pgn, keys, { instanced, note } = {}]) => use(pgn,
      role === DIGITAL_SWITCH ? Object.keys(fields) : keys.filter(key => key in fields), "device",
      { ...(instanced && { instanceOffset: 0 }), ...(note && { note }) }));
  const switchBank = !!(simulations[role] as Definition | undefined)?.switchBank;
  return [
    ...readings,
    use(60928, ["manufacturerCode", "uniqueNumber"], "request", { note: "Also sent when a client connects" }),
    use(126996, ["modelId", "serialCode"], "request"),
    use(126998, ["label"], "request", { note: "Installation Description #1" }),
    ...(switchBank ? [use(130060, ["channelLabels"], "labels", { note: "One label per named channel of 127501" })] : []),
    ...(role === DIGITAL_SWITCH
      ? [use(130060, ["channelLabels"], "labels", { note: "Custom name per named channel; channel index as hardware channel ID" })]
      : []),
  ];
}

type Profile = Omit<Definition, "defaults"> & {
  template: Device;
  pgns: PgnUse[];
  /** Instance spaces this device occupies; a unit that also sends 127501 takes a switch bank number. */
  instanceGroups: string[];
};

// The catalog defines the product. These synthetic identities belong to the lab.
function profile(role: string, src: number, uniqueNumber: number, serialCode = "LAB-" + src): Profile {
  const { defaults, ...definition } = simulations[role]! as Definition;
  const { nodes, instanceGroup } = definition;
  if (nodes) checkNodes(role, nodes);
  const bank = instanceGroup !== "switch" && nodes?.some(node => node.messages.some(m => m.pgn === 127501));
  return {
    ...definition,
    instanceGroups: bank ? [instanceGroup, "switch"] : [instanceGroup],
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
    deviceClass: 60, deviceFunction: 130, productCode: 404, instanceGroup: "environment", instanceGroups: ["environment"],
  },
};

// Every other library model with replay data needs no code here: just a free block of lab addresses.
let nextSource = 80;
for (const [role, { nodes }] of Object.entries(simulations as Record<string, Definition>)) {
  if (!nodes || Object.hasOwn(profiles, role)) continue;
  profiles[role] = profile(role, nextSource, 403000 + nextSource);
  nextSource += nodes.length;
}

/** The logical NMEA 2000 addresses one device claims: node i is at the base address and identity plus i. */
export function deviceNodes({ role, src, uniqueNumber, modelId }: Device) {
  const { nodes, template } = profiles[role]!;
  return (nodes ?? [undefined]).map((node, i) => ({
    src: src + i,
    uniqueNumber: uniqueNumber + i,
    node,
    // An edited Model ID renames the first address; the others keep the library's.
    modelId: !node || (i === 0 && modelId !== template.modelId) ? modelId : node.modelId,
  }));
}

/** A library device whose 127501 bank takes 127502, and the reading behind each indicator. */
export function switchBankKeys(role: string): Record<number, string> | undefined {
  const { switchBank, nodes } = profiles[role]!;
  if (!switchBank) return;
  return Object.fromEntries((nodes ?? []).flatMap(node => node.messages.filter(m => m.pgn === 127501)
    .flatMap(m => Object.entries(m.bind ?? {}).flatMap(([field, binding]) => {
      const indicator = /^indicator(\d+)$/.exec(field)?.[1];
      return indicator ? [[Number(indicator), bindingKey(binding)]] : [];
    }))));
}

export const LABEL_LIMITS = { label: 70, channelLabel: 32 };

export function hasChannelLabels(role: string) {
  return profiles[role]?.pgns.some(use => use.pgn === 130060) ?? false;
}

/** The switch bank's channel names. The bank also has readings that aren't channels. */
export const circuits = Object.entries(profiles.switch!.fields).filter(([key]) => isChannel(key)).map(([, field]) => field.label);

// A new boat's instruments. Library models added later don't join it.
const DEFAULT_ROLES = ["switch", "battery", "navigation", "multisensor", "wind", ENGINE_GATEWAY, "tank"];

export function defaultConfig(): BusConfig {
  const devices = DEFAULT_ROLES.map(role => structuredClone(profiles[role]!.template));
  devices.push({ ...profiles.battery!.template, src: 22, instance: 1, serialCode: "LAB-22", uniqueNumber: 204813,
    values: { voltage: 12.88, current: 0, temperature: 24 } });
  for (const fluid of [1, 2]) {
    devices.push({ ...profiles.tank!.template, src: 67 + fluid, instance: fluid,
      serialCode: `TANK-${fluid + 1}`, uniqueNumber: 401992 + fluid,
      values: { fluid, level: fluid === 1 ? 62 : 28, capacity: fluid === 1 ? 260 : 120 } });
  }
  return { devices };
}

// Saved boats and exports may name profiles that have since been replaced. The S270 engine isn't on
// NMEA 2000; its YDEG-04 gateway is. The CZone COI and DST XXX turned out to be the same units as the
// Control 1 and DST810 listings, which keep their profile IDs.
const RETIRED: Record<string, string> = {
  s270: ENGINE_GATEWAY,
  "czone-coi": "switch",
  "airmar-dst-xxx": "multisensor",
};
// Default Model IDs saved by earlier builds, replaced by what the unit reports. Custom names stay.
const OLD_MODEL_IDS: Record<string, string> = {
  s270: "Hyundai SeasAll S270",
  switch: "CZone Control 1",
  multisensor: "Airmar DST810",
};

// Readings a profile has since dropped: the real YDEG-04 sends coolant, not oil temperature or load.
// A library release that still defines them keeps them.
const DROPPED_READINGS: Record<string, string[]> = { [ENGINE_GATEWAY]: ["oil", "load"] };

function droppedReadings(d: Device) {
  const dropped = Object.hasOwn(DROPPED_READINGS, d?.role) ? DROPPED_READINGS[d.role]! : [];
  if (!d?.values || typeof d.values !== "object") return [];
  return dropped.filter(key => Object.hasOwn(d.values, key) && !Object.hasOwn(profiles[d.role]!.fields, key));
}

// The Control 1 listing let every output be On, Off, Error or Unavailable; the COI's first twelve are
// only on or off. Its boats have no battery voltage yet, which tells them apart.
function legacyBank(d: Device) {
  if (d?.role !== "switch" || !d.values || typeof d.values !== "object" || Object.hasOwn(d.values, "voltage")) return d;
  const stale = Object.entries(profiles.switch!.fields)
    .filter(([key, { max }]) => isChannel(key) && max === 1 && d.values[key]! > 1 && d.values[key]! <= 3);
  if (!stale.length) return d;
  return { ...d, values: { ...d.values, ...Object.fromEntries(stale.map(([key]) => [key, 0])) } };
}

// Readings a profile gained after boats were saved, e.g. the COI's outputs 17 and 18.
function missingReadings(d: Device) {
  const profile = Object.hasOwn(profiles, d?.role) ? profiles[d.role] : undefined;
  if (!profile || !d.values || typeof d.values !== "object") return [];
  return Object.keys(profile.fields).filter(key => !Object.hasOwn(d.values, key));
}

/**
 * Moves devices on retired profiles to their replacement, and adds and removes readings as profiles
 * change, keeping address, instance, the other saved readings and labels.
 */
export function upgradeConfig(config: BusConfig): BusConfig {
  if (!Array.isArray(config?.devices)) return config;
  // Boats saved with a scenario lose it: every boat now fluctuates around its saved readings.
  const scenario = Object.hasOwn(config, "scenario");
  const upgrade = (device: Device) => {
    let d = device;
    if (Object.hasOwn(RETIRED, d?.role)) d = { ...d, role: RETIRED[d.role]! };
    if (Object.hasOwn(OLD_MODEL_IDS, device?.role) && device.modelId === OLD_MODEL_IDS[device.role]) {
      d = { ...d, modelId: profiles[d.role]!.template.modelId };
    }
    d = legacyBank(d);
    const missing = missingReadings(d);
    const dropped = droppedReadings(d);
    if (!missing.length && !dropped.length) return d;
    const defaults = profiles[d.role]!.template.values;
    const values = { ...d.values, ...Object.fromEntries(missing.map(key => [key, defaults[key]!])) };
    for (const key of dropped) delete values[key];
    return { ...d, values };
  };
  const devices = config.devices.map(upgrade);
  return !scenario && devices.every((d, i) => d === config.devices[i]) ? config : { devices };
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
  if (!config || Object.keys(config).length !== 1 || !Array.isArray(config.devices) || config.devices.length > 252) {
    throw new Error("Invalid device list");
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
    const { fields, template, instanceGroups, dcChannels, totalCurrentLimit } = profiles[d.role]!;
    const count = dcChannels?.length ?? 1;
    if (d.instance + count > 253) throw new Error(`The ${count} data instances must fit within 0–252.`);
    const nodes = deviceNodes(d);
    const last = nodes.at(-1)!;
    if (last.src > 251 || last.uniqueNumber > 2097151) {
      throw new Error(`This device claims ${nodes.length} consecutive addresses and unique numbers; they must all fit.`);
    }
    const instances = instanceGroups.flatMap(group =>
      Array.from({ length: count }, (_, i) => `${group} instance ${d.instance + i}`));
    const claimed = nodes.flatMap(n => [`address ${n.src}`, `identity ${d.manufacturerCode}:${n.uniqueNumber}`]);
    for (const key of [...claimed, ...instances]) {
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
