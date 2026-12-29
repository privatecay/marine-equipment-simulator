import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { build } from "../apps/simulator/src/version.ts";

const [requested, ...extra] = process.argv.slice(2);
if ((requested !== undefined && !/^[a-f0-9]{40}$/.test(requested)) || extra.length) {
  throw new Error("Usage: pnpm library:update [full Marine Equipment Library commit SHA, default: latest on main]");
}
const sha = requested ?? execFileSync("git",
  ["ls-remote", "https://github.com/privatecay/marine-equipment-library.git", "refs/heads/main"], { encoding: "utf8" })
  .split(/\s/)[0];
if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("Couldn't read the latest Marine Equipment Library commit from GitHub.");
const manifest = new URL("../package.json", import.meta.url);
const before = readFileSync(manifest, "utf8");
if (build.library === sha) {
  console.log(`Already using ${sha}`);
} else {
  writeFileSync(manifest, before.replace(build.library, sha));
  try {
    execFileSync("pnpm", ["install", "--no-frozen-lockfile", "--ignore-scripts"], {
      cwd: new URL("../", import.meta.url), stdio: "inherit",
    });
  } catch (error) {
    writeFileSync(manifest, before);
    throw error;
  }
  console.log(`Updated Marine Equipment Library ${build.library} → ${sha}`);
}
