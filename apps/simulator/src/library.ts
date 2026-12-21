import { catalog } from "@privatecay/device-library";
import { profiles } from "@privatecay/nmea-sim";
import { globSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Views are relative to each model's folder, not its display name or profile ID.
const root = dirname(fileURLToPath(import.meta.resolve("@privatecay/device-library")));
const folders = new Map<string, string>();
for (const path of globSync("manufacturers/*/*/device.json", { cwd: root })) {
  const { profile } = JSON.parse(readFileSync(join(root, path), "utf8"));
  folders.set(profile, dirname(join(root, path)));
}

// Only serve the exact, approved assets indexed at startup. Never resolve a request path on disk.
export const images = new Map<string, Buffer>();
export const artwork: Record<string, string[]> = Object.create(null);
const manufacturers: Record<string, Record<string, object>> = Object.create(null);
export const library = { version: catalog.version, manufacturers };

for (const [make, models] of Object.entries(catalog.manufacturers)) {
  for (const [model, device] of Object.entries(models)) {
    const { profile, description, functions, protocols, simulatedPGNs, views } = device;
    if (!simulatedPGNs.length || !Object.hasOwn(profiles, profile)) continue;
    (manufacturers[make] ??= Object.create(null))[model] = {
      profile, description, functions, protocols, simulatedPGNs,
    };
    for (const [name, view] of Object.entries(views ?? {})) {
      if (view.status !== "approved") continue;
      if (!/^[\w-]+$/.test(name) || !/^images\/[\w-]+\.svg$/.test(view.asset)) {
        throw new Error(`Invalid artwork for ${profile}: ${name}`);
      }
      images.set(`/art/${profile}/${name}.svg`, readFileSync(join(folders.get(profile)!, view.asset)));
      (artwork[profile] ??= []).push(name);
    }
  }
}
