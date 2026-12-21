import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { lanAddress } from "./discovery.js";
import { startSimulator } from "./server.js";

const directory = process.env.SIM_DATA_DIR ?? "./data";
const passwordFile = join(directory, "admin-password.txt");
const password = process.env.SIM_ADMIN_PASSWORD ??
  (existsSync(passwordFile) ? readFileSync(passwordFile, "utf8").trim() : undefined);
const bonjour = process.env.SIM_BONJOUR;
const rawHost = process.env.SIM_RAW_HOST;
const server = await startSimulator({
  directory, password, host: process.env.SIM_HOST ?? "127.0.0.1",
  rawHost: rawHost !== undefined || bonjour === "on" ? lanAddress(rawHost) : undefined,
  bonjour: bonjour === "on" || bonjour === "relay" ? bonjour : undefined,
  bonjourName: process.env.SIM_BONJOUR_NAME,
  catalogFetch: process.env.SIM_CATALOG_SYNC === "off" ? undefined : fetch,
});
console.log(`Marine Instrument Lab: device manager on ${server.httpPort}, YDWG RAW TCP on ${server.tcpPort}`);
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => void server.close());
