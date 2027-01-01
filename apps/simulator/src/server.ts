import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import {
  CZoneSwitching, DeviceBus, LABEL_LIMITS, PGN_NAMES, profiles, startGateway, upgradeConfig, validateConfig,
  type BusConfig, type CZoneOptions,
} from "../../../packages/nmea-sim/dist/index.js";
import { active, changeBoat, loadFleet, updateActive, type BoatAction, type Fleet } from "./boats.js";
import { startCatalog } from "./catalog-sync.js";
import { advertise, labId } from "./discovery.js";
import { networkDevices, networkMonitor } from "./network.js";
import { build, isNewer, releaseChecker } from "./version.js";

interface Settings {
  directory: string;
  password?: string;
  host?: string;
  rawHost?: string;
  bonjour?: "on" | "relay";
  bonjourName?: string;
  httpPort?: number;
  tcpPort?: number;
  catalogFetch?: typeof fetch;
  /** False ignores the downloaded snapshot, so the bundled library is used. */
  catalogCache?: boolean;
  /** CZone switching on the switch bank; off when omitted. */
  czone?: CZoneOptions;
}

const assets = new Map([
  ["/", "text/html"],
  ["/style.css", "text/css"],
  ["/app.js", "text/javascript"],
  ["/theme.js", "text/javascript"],
  ["/instruments.svg", "image/svg+xml"],
]);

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
  if ("config" in next) {
    next.config = upgradeConfig(next.config);
    validateConfig(next.config);
  }
  else if (!next.boat || typeof next.boat !== "object" || Array.isArray(next.boat)) throw new Error("Invalid boat action.");
  return next;
}

export async function startSimulator({
  directory, password, host = "0.0.0.0", rawHost = host, httpPort = 8080, tcpPort = 2223,
  bonjour, bonjourName, catalogFetch, catalogCache, czone: czoneOptions,
}: Settings) {
  if (password !== undefined && password.length < 12) throw new Error("Set a simulator password of at least 12 characters");
  const auth = password === undefined ? null : Buffer.from(`Basic ${Buffer.from(`admin:${password}`).toString("base64")}`);
  mkdirSync(directory, { recursive: true });
  const id = bonjour && labId(directory);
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
  const czone = czoneOptions && new CZoneSwitching(czoneOptions);
  let bus = new DeviceBus(active(state).config, onCommand, Date.now(), { czone });
  const network = networkMonitor();
  // Keep TCP connections open while switching to a fresh simulation clock and samples.
  const gateway = await startGateway(tcpPort, {
    discover: (pgn, dst) => bus.discover(pgn, dst),
    command: (bank, changes) => bus.command(bank, changes),
    receive: frame => bus.receive(frame),
  }, rawHost, { onLine: (line, origin) => network.record(line, origin) });

  const latestRelease = releaseChecker();
  const catalog = startCatalog(directory, catalogFetch, catalogCache);
  let nextRefresh = 0;
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'");
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    const [path = "", query = ""] = req.url?.split("?") ?? [];
    if (path === "/health" && req.method === "GET") {
      return json(200, { ok: true, labId: bonjour === "relay" ? id : undefined });
    }
    if (auth) {
      const provided = Buffer.from(req.headers.authorization ?? "");
      if (provided.length !== auth.length || !timingSafeEqual(provided, auth)) {
        res.setHeader("WWW-Authenticate", 'Basic realm="NMEA Lab", charset="UTF-8"');
        return json(401, { error: "Sign in as admin" });
      }
    }
    if (path === "/api/version" && req.method === "GET") return json(200, { ...build, catalog: catalog.status });
    if (path === "/api/network" && req.method === "GET") {
      const since = Number(new URLSearchParams(query).get("since"));
      return json(200, {
        ...network.snapshot(Number.isSafeInteger(since) ? since : 0),
        devices: networkDevices(active(state).config), clients: gateway.clients,
      });
    }
    if (path === "/api/updates" && req.method === "POST") {
      if (req.headers["sec-fetch-site"] === "cross-site" || req.headers["x-check-updates"] !== "1") {
        return json(403, { error: "Expected a same-origin update check." });
      }
      try {
        const latest = await latestRelease();
        return json(200, { latest, newer: latest !== null && isNewer(latest, build.version) });
      } catch {
        return json(503, { error: "Release information unavailable." });
      }
    }
    if (path === "/api/library/refresh" && req.method === "POST") {
      if (req.headers["sec-fetch-site"] === "cross-site" || req.headers["x-refresh-library"] !== "1") {
        return json(403, { error: "Expected a same-origin library refresh." });
      }
      if (!catalogFetch) return json(403, { error: "Library sync is disabled." });
      if (Date.now() < nextRefresh) return json(429, { error: "Please wait a few seconds before refreshing again." });
      nextRefresh = Date.now() + 10_000;
      return json(await catalog.refresh() ? 200 : 503, catalog.status);
    }
    if (path === "/library.json" && req.method === "GET") {
      return json(200, { ...catalog.current.library, status: catalog.status });
    }
    const image = catalog.current.images.get(path);
    if (image && req.method === "GET") {
      res.writeHead(200, { "Content-Type": image.type, "Content-Security-Policy": "sandbox; default-src 'none'" });
      return res.end(image.body);
    }
    const asset = assets.get(path);
    if (asset && req.method === "GET") {
      try {
        const url = path === "/instruments.svg"
          ? new URL(import.meta.resolve("@privatecay/marine-equipment-library/instruments.svg"))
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
        bus = new DeviceBus(active(state).config, onCommand, Date.now(), { czone });
        gateway.recent.length = 0;
        network.reset();
        gateway.send(bus.discover(60928, 255));
      }
    } else if (req.method !== "GET") return json(405, { error: "Use GET or PUT" });
    json(200, {
      revision: state.revision, activeBoat: state.activeBoat,
      boats: state.boats.map(({ id, name }) => ({ id, name })), config: active(state).config,
      profiles, artwork: catalog.current.artwork, catalog: catalog.status,
      liveReadings: bus.liveReadings, clients: gateway.clients, recent: gateway.recent,
      pgnNames: PGN_NAMES, labelLimits: LABEL_LIMITS, labelPeriodMs: bus.labelPeriodMs,
      czone: czone ? {
        mode: czone.mode, bankInstance: czone.config.bankInstance, statusPeriodMs: czone.config.statusPeriodMs,
        reports: czone.config.modes[czone.mode].reports,
        circuits: czone.config.circuits.map(({ name, channel }) => ({ name, channel })),
      } : null,
    });
  });
  let withdraw: (() => Promise<void>) | undefined;
  try {
    server.listen(httpPort, host);
    await once(server, "listening");
    if (bonjour === "on" && id) withdraw = advertise(rawHost, gateway.port, id, bonjourName);
  } catch (error) {
    server.close();
    await Promise.all([gateway.close(), catalog.close()]);
    throw error;
  }
  // Replayed messages repeat as often as every 50 ms; a finer tick keeps their rates.
  const timer = setInterval(() => gateway.send(bus.tick()), 10);
  return {
    httpPort: (server.address() as import("node:net").AddressInfo).port,
    tcpPort: gateway.port,
    async close() {
      clearInterval(timer);
      const httpClosed = new Promise<void>(resolve => server.close(() => resolve()));
      // Node can wait for a browser's speculative connection to send its first
      // request. Give active requests time to finish, then close remaining sockets.
      const drain = setTimeout(() => server.closeAllConnections(), 2000);
      try {
        await Promise.all([withdraw?.(), gateway.close(), httpClosed, catalog.close()]);
      } finally {
        clearTimeout(drain);
      }
    },
  };
}
