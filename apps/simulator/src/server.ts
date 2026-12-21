import { catalog } from "@privatecay/device-library";
import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import {
  DeviceBus, profiles, scenarios, startGateway, validateConfig, type BusConfig,
} from "@privatecay/nmea-sim";
import { active, changeBoat, loadFleet, updateActive, type BoatAction, type Fleet } from "./boats.js";

interface Settings {
  directory: string;
  password?: string;
  host?: string;
  httpPort?: number;
  tcpPort?: number;
}

const assets = new Map([
  ["/", "text/html"],
  ["/style.css", "text/css"],
  ["/app.js", "text/javascript"],
  ["/helm.js", "text/javascript"],
  ["/instruments.svg", "image/svg+xml"],
]);

// The shared catalog can include equipment with no simulated sender.
const library: typeof catalog = { version: catalog.version, manufacturers: Object.create(null) };
for (const [make, models] of Object.entries(catalog.manufacturers)) {
  const supported = Object.entries(models).filter(([, device]) =>
    device.simulatedPGNs.length && Object.hasOwn(profiles, device.profile));
  if (supported.length) library.manufacturers[make] = Object.fromEntries(supported);
}

type Change = { revision: number } & ({ config: BusConfig } | { boat: BoatAction });

async function readState(req: IncomingMessage): Promise<Change> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 256 * 1024) throw new Error("Configuration is too large");
    chunks.push(chunk);
  }
  const next = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!Number.isSafeInteger(next?.revision) || next.revision < 0) throw new Error("Invalid revision.");
  if (("boat" in next) === ("config" in next)) throw new Error("Provide either a configuration or a boat action.");
  if ("config" in next) validateConfig(next.config);
  else if (!next.boat || typeof next.boat !== "object" || Array.isArray(next.boat)) throw new Error("Invalid boat action.");
  return next;
}

export async function startSimulator({ directory, password, host = "0.0.0.0", httpPort = 8080, tcpPort = 2223 }: Settings) {
  if (password !== undefined && password.length < 12) throw new Error("Set a simulator password of at least 12 characters");
  const auth = password === undefined ? null : Buffer.from(`Basic ${Buffer.from(`admin:${password}`).toString("base64")}`);
  mkdirSync(directory, { recursive: true });
  const file = join(directory, "devices.json");
  const existing = existsSync(file);
  let state = loadFleet(existing ? readFileSync(file, "utf8") : undefined);

  // Serialize infrequent config changes; neither the polling UI nor the simulation clock writes to disk.
  function save(fleet: Fleet) {
    const next = { ...fleet, revision: state.revision + 1 };
    if (!Number.isSafeInteger(next.revision)) return false;
    try {
      writeFileSync(`${file}.tmp`, JSON.stringify(next, null, 2), { mode: 0o600, flush: true });
      renameSync(`${file}.tmp`, file);
      state = next;
      return true;
    } catch (error) {
      console.error("Unable to persist simulator configuration", error);
      return false;
    }
  }
  if (!existing && !save(state)) throw new Error("Simulator data directory is not writable");
  const onCommand = (config: BusConfig) => save(updateActive(state, { config }));
  let bus = new DeviceBus(active(state).config, onCommand);
  // Keep TCP connections open while switching to a fresh simulation clock and samples.
  const gateway = await startGateway(tcpPort, {
    discover: (pgn, dst) => bus.discover(pgn, dst),
    command: (bank, changes) => bus.command(bank, changes),
  }, host);

  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'");
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    const path = req.url?.split("?")[0] ?? "";
    if (path === "/health" && req.method === "GET") return json(200, { ok: true });
    if (auth) {
      const provided = Buffer.from(req.headers.authorization ?? "");
      if (provided.length !== auth.length || !timingSafeEqual(provided, auth)) {
        res.setHeader("WWW-Authenticate", 'Basic realm="NMEA Lab", charset="UTF-8"');
        return json(401, { error: "Sign in as admin" });
      }
    }
    if (path === "/library.json" && req.method === "GET") return json(200, library);
    const asset = assets.get(path);
    if (asset && req.method === "GET") {
      try {
        const url = path === "/instruments.svg"
          ? new URL(import.meta.resolve("@privatecay/device-library/instruments.svg"))
          : new URL(`../public${path === "/" ? "/index.html" : path}`, import.meta.url);
        const body = await readFile(url);
        res.writeHead(200, { "Content-Type": `${asset}; charset=utf-8` });
        res.end(body);
      } catch {
        return json(404, { error: "Not found" });
      }
      return;
    }
    if (path !== "/api/state") return json(404, { error: "Not found" });
    if (req.method === "PUT") {
      if (req.headers["sec-fetch-site"] === "cross-site" || !req.headers["content-type"]?.startsWith("application/json")) {
        return json(403, { error: "Expected a same-origin JSON request" });
      }
      let change: Change;
      let next: Fleet;
      try {
        change = await readState(req);
        // No awaits between the revision check and commit; RAW commands also advance it.
        if (state.revision !== change.revision) return json(409, { error: "Configuration changed. Refresh before saving." });
        next = "boat" in change ? changeBoat(state, change.boat) : updateActive(state, { config: change.config });
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : "Invalid configuration" });
      }
      if (!save(next)) return json(500, { error: "Cannot write devices.json. Check data folder permissions." });
      if ("config" in change) {
        gateway.send(bus.configure(change.config));
      } else if (change.boat.action !== "rename") {
        bus = new DeviceBus(active(state).config, onCommand);
        gateway.recent.length = 0;
        gateway.send(bus.discover(60928, 255));
      }
    } else if (req.method !== "GET") return json(405, { error: "Use GET or PUT" });
    json(200, {
      revision: state.revision, activeBoat: state.activeBoat,
      boats: state.boats.map(({ id, name }) => ({ id, name })), config: active(state).config,
      profiles, scenarios, liveReadings: bus.liveReadings, clients: gateway.clients, recent: gateway.recent,
    });
  });
  try {
    server.listen(httpPort, host);
    await once(server, "listening");
  } catch (error) {
    await gateway.close();
    throw error;
  }
  const timer = setInterval(() => gateway.send(bus.tick()), 50);
  return {
    httpPort: (server.address() as import("node:net").AddressInfo).port,
    tcpPort: gateway.port,
    async close() {
      clearInterval(timer);
      await Promise.all([gateway.close(), new Promise<void>(resolve => server.close(() => resolve()))]);
    },
  };
}
