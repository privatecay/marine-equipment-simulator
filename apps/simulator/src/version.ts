import { readFileSync } from "node:fs";

const manifest = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as {
  version: string; dependencies: Record<string, string>;
};
const pin = manifest.dependencies["@privatecay/marine-equipment-library"]
  ?.match(/^https:\/\/codeload\.github\.com\/privatecay\/marine-equipment-library\/tar\.gz\/([a-f0-9]{40})$/);
if (!pin) throw new Error("Missing Marine Equipment Library commit in package.json");

export const build = {
  version: manifest.version,
  channel: process.env.SIM_CHANNEL || "local",
  revision: process.env.SIM_REVISION || "",
  library: pin[1]!,
};

// No startup or background traffic. Share a single request across clients, including offline retries.
export function releaseChecker(request = fetch) {
  let cached: Promise<string | null> | undefined;
  let expires = 0;
  return () => {
    if (!cached || Date.now() >= expires) {
      expires = Date.now() + 60_000;
      cached = request("https://api.github.com/repos/privatecay/marine-equipment-simulator/releases/latest", {
        headers: { "User-Agent": "Marine-Equipment-Simulator" },
        signal: AbortSignal.timeout(5000),
      }).then(async response => {
        if (response.status === 404) return null;
        if (!response.ok) throw new Error("Release check failed");
        const { tag_name } = await response.json() as { tag_name?: unknown };
        if (typeof tag_name !== "string" || !/^v\d+\.\d+\.\d+$/.test(tag_name)) throw new Error("Invalid release");
        expires = Date.now() + 60 * 60_000;
        return tag_name.slice(1);
      });
    }
    return cached;
  };
}

export function isNewer(latest: string, current: string) {
  const installed = current.split(".").map(Number);
  for (const [i, component] of latest.split(".").entries()) {
    if (Number(component) !== installed[i]) return Number(component) > installed[i]!;
  }
  return false;
}
