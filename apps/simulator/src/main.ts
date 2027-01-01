import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { lanAddress } from "./discovery.js";
import { parseCZoneConfig, type CZoneMode } from "../../../packages/nmea-sim/dist/index.js";
import { startSimulator } from "./server.js";

const directory = process.env.SIM_DATA_DIR ?? "./data";
const passwordFile = join(directory, "admin-password.txt");
const password = process.env.SIM_ADMIN_PASSWORD ??
  (existsSync(passwordFile) ? readFileSync(passwordFile, "utf8").trim() : undefined);
const bonjour = process.env.SIM_BONJOUR;
const rawHost = process.env.SIM_RAW_HOST;
const czoneMode = (process.env.SIM_CZONE || "off") as CZoneMode | "off";
if (!["off", "standard", "proprietary"].includes(czoneMode)) {
  throw new Error("SIM_CZONE must be off, standard or proprietary");
}
const czoneFile = process.env.SIM_CZONE_CONFIG;
const czone = czoneMode === "off" ? undefined : {
  mode: czoneMode,
  config: czoneFile ? parseCZoneConfig(JSON.parse(readFileSync(czoneFile, "utf8"))) : undefined,
};
const server = await startSimulator({
  directory, password, host: process.env.SIM_HOST ?? "127.0.0.1",
  rawHost: rawHost !== undefined || bonjour === "on" ? lanAddress(rawHost) : undefined,
  bonjour: bonjour === "on" || bonjour === "relay" ? bonjour : undefined,
  bonjourName: process.env.SIM_BONJOUR_NAME,
  // "bundled" also ignores an earlier download, which may be older than this build's library.
  catalogFetch: ["off", "bundled"].includes(process.env.SIM_CATALOG_SYNC ?? "") ? undefined : fetch,
  catalogCache: process.env.SIM_CATALOG_SYNC !== "bundled",
  czone,
});
console.log(`Marine Equipment Simulator: device manager on ${server.httpPort}, YDWG RAW TCP on ${server.tcpPort}`);
if (czone) console.log(`CZone switching: ${czone.mode} mode on switch instance 0. Lab network only, never a real CAN bus.`);
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => void server.close());
