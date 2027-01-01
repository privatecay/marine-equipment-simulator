import { existsSync, readFileSync, statSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bundledCatalog, parseCatalog } from "./library.js";

const feedURL = "https://privatecay.github.io/marine-equipment-library/lab-catalog.json";
const maxBytes = 8 * 1024 * 1024;
const interval = 6 * 60 * 60 * 1000;

async function download(response: Response) {
  // Bound the decoded body as well as Content-Length (Pages may gzip it).
  if (response.status !== 200 || !response.body || Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel();
    throw new Error("Catalog download failed");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error("Catalog exceeds size limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function startCatalog(directory: string, request?: typeof fetch, useCache = true) {
  const file = join(directory, "lab-catalog.json");
  const shutdown = new AbortController();
  let current = bundledCatalog;
  let source = "bundled";
  let checkedAt: string | null = null;
  let error: string | null = null;
  let etag: string | null = null;
  let pending: Promise<boolean> | undefined;

  try {
    if (useCache && existsSync(file) && statSync(file).size <= maxBytes) {
      current = parseCatalog(JSON.parse(readFileSync(file, "utf8")));
      source = "cached";
    }
  } catch {
    error = "Invalid cache. Using the bundled library.";
  }

  async function update() {
    if (!request || shutdown.signal.aborted) return false;
    try {
      const response = await request(feedURL, {
        redirect: "error",
        signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(15_000)]),
        headers: etag ? { "If-None-Match": etag } : {},
      });
      if (response.status !== 304 || !etag) {
        const bytes = await download(response);
        const next = parseCatalog(JSON.parse(bytes.toString("utf8")));
        if (source === "bundled" || current.library.revision !== next.library.revision) {
          // Commit the snapshot and all artwork together, independently of devices.json.
          const temp = `${file}.tmp`;
          try {
            await writeFile(temp, bytes, { mode: 0o600, flush: true, signal: shutdown.signal });
            await rename(temp, file);
          } catch (cause) {
            await rm(temp, { force: true }).catch(() => {});
            throw cause;
          }
        }
        current = next;
        etag = response.headers.get("etag");
      }
      source = "published";
      error = null;
      return true;
    } catch {
      error = "Refresh failed. Keeping the current library.";
      return false;
    } finally {
      checkedAt = new Date().toISOString();
    }
  }

  function refresh() {
    pending ??= update().finally(() => { pending = undefined; });
    return pending;
  }

  const timer = request ? setInterval(refresh, interval).unref() : undefined;
  if (request) void refresh();
  return {
    refresh,
    get current() { return current; },
    get status() {
      return { revision: current.library.revision, source, checkedAt, error, enabled: !!request };
    },
    async close() {
      clearInterval(timer);
      shutdown.abort();
      await pending;
    },
  };
}
