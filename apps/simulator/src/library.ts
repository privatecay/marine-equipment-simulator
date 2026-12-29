import { catalog, simulations, type Instrument } from "@privatecay/marine-equipment-library";
import { profiles } from "../../../packages/nmea-sim/dist/index.js";
import { strict as assert } from "node:assert";
import { globSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { build } from "./version.js";

type Artwork = Record<string, { format: string; data: string }>;
type Summary = Pick<Instrument, "profile" | "description" | "functions" | "protocols" | "simulatedPGNs" | "specifications">;
type Listing = Summary & { simulatable: boolean; views: Record<string, string> };
const types = { svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", webp: "image/webp" };
const bundledPGNs = new Map(Object.values(catalog.manufacturers).flatMap(models =>
  Object.values(models).map(device => [device.profile, device.simulatedPGNs] as const)));

// Build the same data-only input as the Pages publisher for first use offline.
export function bundledFeed() {
  const root = dirname(fileURLToPath(import.meta.resolve("@privatecay/marine-equipment-library")));
  const devices = [];
  for (const path of globSync("manufacturers/*/*/device.json", { cwd: root }).sort()) {
    const file = join(root, path);
    const { manufacturer, model } = JSON.parse(readFileSync(file, "utf8"));
    const { profile, description, functions, protocols, simulatedPGNs, specifications, views } =
      catalog.manufacturers[manufacturer]![model]!;
    const artwork: Artwork = {};
    for (const [name, view] of Object.entries(views ?? {})) {
      if (view.status !== "approved") continue;
      assert(/^images\/[a-z0-9-]+\.(svg|webp|png|jpg)$/.test(view.asset));
      artwork[name] = {
        format: view.asset.split(".").pop()!,
        data: readFileSync(join(dirname(file), view.asset)).toString("base64"),
      };
    }
    devices.push({ manufacturer, model, profile, description, functions, protocols, simulatedPGNs,
      specifications, simulation: simulations[profile] ?? null, artwork });
  }
  return { version: 1, revision: build.library, devices };
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= 4096;
}

function checkDepth(value: unknown, depth = 0) {
  assert(depth <= 20);
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) checkDepth(child, depth + 1);
  }
}

function decodeImage(value: unknown) {
  assert(record(value) && typeof value.format === "string" && Object.hasOwn(types, value.format));
  assert(typeof value.data === "string" && value.data.length > 0);
  const body = Buffer.from(value.data, "base64");
  assert(body.toString("base64") === value.data);
  const format = value.format as keyof typeof types;
  if (format === "svg") {
    const svg = body.toString("utf8").trim();
    assert(/^<svg\s/.test(svg) && svg.endsWith("</svg>"));
    assert(!/<(?:script|foreignObject|iframe|style|\?|!(?!--))|\son\w+\s*=|href\s*=\s*["'](?!#)/i.test(svg));
  } else if (format === "png") {
    assert(body.subarray(0, 8).toString("hex") === "89504e470d0a1a0a");
  } else if (format === "jpg") {
    assert(body.subarray(0, 3).toString("hex") === "ffd8ff");
  } else {
    assert(body.toString("ascii", 0, 4) === "RIFF" && body.toString("ascii", 8, 12) === "WEBP");
  }
  return { format, type: types[format], body };
}

// Never import downloaded code or use remote defaults to configure the bus.
// A catalog revision is installed only after the entire snapshot validates.
export function parseCatalog(feed: unknown) {
  assert(record(feed) && feed.version === 1 && text(feed.revision) && /^[a-f0-9]{40}$/.test(feed.revision));
  assert(Array.isArray(feed.devices) && feed.devices.length && feed.devices.length <= 5000);
  const manufacturers: Record<string, Record<string, Listing>> = Object.create(null);
  const artwork: Record<string, Record<string, string>> = Object.create(null);
  const images = new Map<string, ReturnType<typeof decodeImage>>();
  const seen = new Set<string>();
  for (const device of feed.devices) {
    assert(record(device));
    const { manufacturer, model, profile, description, functions, protocols, simulatedPGNs,
      specifications, simulation, artwork: assets } = device;
    assert(text(manufacturer) && text(model) && text(description));
    assert(text(profile) && /^[a-z][a-z0-9-]*$/.test(profile) && !seen.has(profile));
    seen.add(profile);
    assert(Array.isArray(functions) && functions.every(text) && Array.isArray(protocols) && protocols.every(text));
    assert(Array.isArray(simulatedPGNs) && simulatedPGNs.every(n => Number.isInteger(n) && n > 0 && n <= 262143));
    assert(specifications === "NA" || record(specifications));
    assert(simulation === null || record(simulation));
    checkDepth(specifications);
    checkDepth(simulation);
    assert(record(assets));
    const views: Record<string, string> = Object.create(null);
    for (const [name, asset] of Object.entries(assets)) {
      assert(/^[a-zA-Z][\w-]*$/.test(name));
      const image = decodeImage(asset);
      const path = `/art/${profile}/${name}.${image.format}`;
      images.set(path, image);
      views[name] = path;
    }
    const simulatable = simulatedPGNs.length > 0 && Object.hasOwn(profiles, profile)
      && isDeepStrictEqual(simulation, simulations[profile])
      && isDeepStrictEqual([...simulatedPGNs].sort(), bundledPGNs.get(profile)?.slice().sort());
    if (Object.hasOwn(profiles, profile)) artwork[profile] = views;
    const models = manufacturers[manufacturer] ??= Object.create(null);
    assert(!Object.hasOwn(models, model));
    models[model] = { profile, description, functions, protocols, simulatedPGNs, specifications, simulatable, views };
  }
  return { library: { version: 1, revision: feed.revision, manufacturers }, artwork, images };
}

export const bundledCatalog = parseCatalog(bundledFeed());
