import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "../apps/simulator/src/version.ts";

const [image, version, flag, ...extra] = process.argv.slice(2);
if (!/^[a-z0-9][a-z0-9.-]*(?::\d+)?(?:\/[a-z0-9][a-z0-9._-]*)+$/.test(image ?? "") ||
    !/^(edge|v?\d+\.\d+\.\d+(?:-[\w.-]+)?)$/.test(version ?? "") ||
    !["--push", "--check"].includes(flag) || extra.length) {
  console.error("Usage: pnpm release:simulator <registry/owner/image> <version> --check|--push");
  process.exit(1);
}

const tag = `${image}:${version}`;
const channel = version === "edge" ? "edge" : version.includes("-") ? "preview" : "stable";
if (channel === "stable" && version.replace(/^v/, "") !== build.version) {
  throw new Error(`Stable image must match simulator version ${build.version}`);
}
const result = spawnSync("docker", [
  "buildx", "build", "--platform", "linux/amd64,linux/arm64",
  "--file", "deploy/simulator/Dockerfile", "--tag", tag,
  "--build-arg", `SIM_CHANNEL=${channel}`, "--build-arg", `SIM_REVISION=${process.env.GITHUB_SHA ?? ""}`,
  "--label", `org.opencontainers.image.version=${version}`,
  "--label", `io.privatecay.marine-equipment-library.revision=${build.library}`,
  ...(flag === "--push" ? ["--push"] : ["--output=type=cacheonly"]), ".",
], { cwd: fileURLToPath(new URL("../", import.meta.url)), stdio: "inherit" });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
console.log(flag === "--push" ? `Published ${tag}` : `Verified build for ${tag}; nothing published.`);
