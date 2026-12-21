import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { build } from "../apps/simulator/src/version.ts";

const [sha, ...extra] = process.argv.slice(2);
if (!/^[a-f0-9]{40}$/.test(sha ?? "") || extra.length) {
  throw new Error("Usage: pnpm library:update <full Device Library commit SHA>");
}
const workspace = new URL("../pnpm-workspace.yaml", import.meta.url);
const before = readFileSync(workspace, "utf8");
if (build.library === sha) {
  console.log(`Already using ${sha}`);
} else {
  writeFileSync(workspace, before.replace(build.library, sha));
  try {
    execFileSync("pnpm", ["install", "--no-frozen-lockfile", "--ignore-scripts"], {
      cwd: new URL("../", import.meta.url), stdio: "inherit",
    });
  } catch (error) {
    writeFileSync(workspace, before);
    throw error;
  }
  console.log(`Updated Device Library ${build.library} → ${sha}`);
}
