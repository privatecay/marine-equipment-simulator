import { randomUUID } from "node:crypto";
import {
  defaultConfig, splitFactoryInstruments, upgradeConfig, validateConfig, type BusConfig,
} from "../../../packages/nmea-sim/dist/index.js";

interface Boat { id: string; name: string; config: BusConfig }
export interface Fleet { revision: number; activeBoat: string; boats: Boat[] }
export interface BoatAction { action: string; id?: string; name?: string; config?: BusConfig }

const parameters: Record<string, string[]> = {
  create: ["name"], clone: ["name"], import: ["name", "config"],
  rename: ["name", "id"], activate: ["id"], delete: ["id"],
};

function boatName(value: unknown) {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 60 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new Error("Enter a boat name of 1–60 characters.");
  }
  return name;
}

export function active(fleet: Fleet) {
  const boat = fleet.boats.find(b => b.id === fleet.activeBoat);
  if (!boat) throw new Error("Unknown boat.");
  return boat;
}

export function loadFleet(contents?: string): Fleet {
  const saved = contents === undefined ? { revision: 0, config: defaultConfig() } : JSON.parse(contents);
  if (!Number.isSafeInteger(saved?.revision) || saved.revision < 0) throw new Error("Invalid devices.json revision");
  if (!("boats" in saved) && !("activeBoat" in saved)) {
    // Keep legacy data untouched on disk until the first successful save.
    const upgraded = upgradeConfig(saved.config);
    validateConfig(upgraded);
    const config = splitFactoryInstruments(upgraded);
    const revision = saved.revision + (config === saved.config ? 0 : 1);
    return { revision, activeBoat: "my-boat", boats: [{ id: "my-boat", name: "My Boat", config }] };
  }
  if (!Array.isArray(saved.boats)) throw new Error("Invalid devices.json boats");
  saved.boats = saved.boats.map((boat: Boat) => boat?.config ? { ...boat, config: upgradeConfig(boat.config) } : boat);
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const boat of saved.boats) {
    const name = boatName(boat?.name).toLowerCase();
    if (typeof boat.id !== "string" || !boat.id.trim() || ids.has(boat.id) ||
      boat.name !== boat.name.trim() || names.has(name)) throw new Error("Invalid boat in devices.json");
    ids.add(boat.id);
    names.add(name);
    validateConfig(boat.config);
  }
  if (!ids.has(saved.activeBoat)) throw new Error("Invalid devices.json active boat");
  return saved;
}

export function updateActive(fleet: Fleet, change: Partial<Pick<Boat, "name" | "config">>): Fleet {
  return { ...fleet, boats: fleet.boats.map(b => b.id === fleet.activeBoat ? { ...b, ...change } : b) };
}

export function changeBoat(fleet: Fleet, command: BoatAction): Fleet {
  const { action, id, config } = command;
  if (typeof action !== "string" || !Object.hasOwn(parameters, action)) throw new Error("Unknown boat action.");
  if (Object.keys(command).some(key => key !== "action" && !parameters[action]!.includes(key))) {
    throw new Error("Invalid boat action parameters.");
  }
  if (action === "activate") {
    if (!id || !fleet.boats.some(b => b.id === id)) throw new Error("Unknown boat.");
    return { ...fleet, activeBoat: id };
  }
  if (id !== undefined && id !== fleet.activeBoat) throw new Error("Only the active boat can be changed.");
  if (action === "delete") {
    const boats = fleet.boats.filter(b => b.id !== fleet.activeBoat);
    if (!boats.length) throw new Error("Cannot delete the last boat.");
    return { ...fleet, activeBoat: boats[0]!.id, boats };
  }

  const name = boatName(command.name);
  const key = name.toLowerCase();
  if (fleet.boats.some(b => b.name.toLowerCase() === key && (action !== "rename" || b.id !== fleet.activeBoat))) {
    throw new Error("A boat with that name already exists.");
  }
  if (action === "rename") return updateActive(fleet, { name });

  let next: BusConfig = { scenario: "normal", devices: [] };
  if (action === "clone") next = structuredClone(active(fleet).config);
  if (action === "import") {
    if (!config) throw new Error("Missing boat configuration.");
    next = upgradeConfig(config);
    validateConfig(next);
  }
  const boat = { id: randomUUID(), name, config: next };
  return { ...fleet, activeBoat: boat.id, boats: [...fleet.boats, boat] };
}
