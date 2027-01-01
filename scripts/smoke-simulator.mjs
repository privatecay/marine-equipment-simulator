// Exercise both shipped Compose projects with disposable data and loopback-only ports.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const image = process.argv[2];
if (!image) throw new Error("Pass the tag of a locally built simulator image");
const id = `nmea-check-${randomUUID().slice(0, 8)}`;
const env = {
  ...process.env, SIM_IMAGE: image, LAB_NETWORK: id,
  SIM_CATALOG_SYNC: "off",
  SIM_DATA: "smoke-data", SIGNALK_DATA: "smoke-data", SIM_USER: "1000:1000",
  SIM_HTTP_BIND: "127.0.0.1:", SIGNALK_HTTP_BIND: "127.0.0.1:",
};

function docker(...args) {
  return execFileSync("docker", args, {
    env, cwd: fileURLToPath(new URL("../", import.meta.url)), encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
  }).trim();
}
function compose(project, ...args) {
  return docker("compose", "-f", `deploy/${project}/docker-compose.yml`, "-f", "deploy/smoke-volumes.yml",
    "-p", `${id}-${project}`, ...args);
}
function start(project) {
  compose(project, "up", "-d", "--force-recreate");
  const sim = project === "simulator";
  return `http://${compose(project, "port", sim ? "nmea-simulator" : "signalk", sim ? "8080" : "3000")}`;
}
async function until(label, check) {
  let last;
  for (let i = 0; i < 90; i++) {
    try {
      if (await check()) return console.log(`PASS ${label}`);
    } catch (error) { last = error; }
    await delay(1000);
  }
  throw new Error(`Timed out: ${label}`, { cause: last });
}
// Readings fluctuate around their saved values, as on a live bus.
const near = (value, target, within) => typeof value === "number" && Math.abs(value - target) <= within;
async function json(url, options) {
  const response = await fetch(url, { signal: AbortSignal.timeout(3000), ...options });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

// No development security file, plugin or host.docker.internal on this isolated test server.
const settings = JSON.stringify({
  interfaces: {}, ssl: false,
  pipedProviders: [{
    id: "lab", enabled: true,
    pipeElements: [{ type: "providers/simple", options: {
      type: "NMEA2000", subOptions: { type: "ydwg02-canboatjs", host: "nmea-simulator", port: "2223" },
    } }],
  }],
});

docker("network", "create", id);
try {
  // The empty /data volume starts root-owned. Only this one-shot initializer
  // can change ownership; the simulator runs with its normal unprivileged user.
  compose("simulator", "run", "--rm", "--no-deps", "-T", "--user", "0:0", "--cap-add", "CHOWN",
    "--entrypoint", "chown", "nmea-simulator", env.SIM_USER, "/data");
  let sim = start("simulator");
  const state = () => json(`${sim}/api/state`);
  async function updateConfig(edit) {
    const { revision, config } = await state();
    edit(config);
    await json(`${sim}/api/state`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ revision, config }),
    });
  }
  const setHouse = online => updateConfig(config => {
    const house = config.devices.find(d => d.role === "battery" && d.instance === 0);
    house.values.voltage = 11.8;
    house.online = online;
  });
  await until("simulator runs alone", async () => (await state()).clients === 0);
  // The CZone COI also reports battery instance 0; power it off so the checks below see the house shunt.
  await updateConfig(config => { config.devices.find(d => d.role === "switch").online = false; });
  compose("signalk", "run", "--rm", "--no-deps", "-T", "--entrypoint", "node", "signalk",
    "-e", 'require("node:fs").writeFileSync("/home/node/.signalk/settings.json", process.argv[1])', settings);
  let sk = start("signalk");
  const batteries = () => json(`${sk}/signalk/v1/api/vessels/self/electrical/batteries`);
  await until("Signal K connected over RAW TCP", async () => (await state()).clients > 0);
  await until("initial voltage", async () => near((await batteries())[0]?.voltage.value, 12.74, 0.041));
  const engine = () => json(`${sk}/signalk/v1/api/vessels/self/propulsion/port`);
  await until("YDEG-04 for the Hyundai SeasAll S270: RPM, fuel rate, coolant temperature and voltage", async () => {
    const port = await engine();
    return near(port.revolutions?.value * 60, 2450, 56) && near(port.fuel?.rate?.value * 3600000, 22.5, 1.21) &&
      near(port.temperature?.value, 351.15, 0.61) && near(port.alternatorVoltage?.value, 14.2, 0.041);
  });
  const stopEngine = rpm => updateConfig(config => { config.devices.find(d => d.src === 66).values.rpm = rpm; });
  await stopEngine(0);
  await until("stopped engine reports zero RPM and fuel rate", async () => {
    const port = await engine();
    return port.revolutions?.value === 0 && port.fuel?.rate?.value === 0;
  });
  await stopEngine(2450);
  // The YDEG-04 also reports battery instance 0; power it off so the checks below see only the house shunt.
  await updateConfig(config => { config.devices.find(d => d.src === 66).online = false; });
  await until("DST810 depth, water temperature and speed alongside independent GPS speed", async () => {
    const { environment, navigation } = await json(`${sk}/signalk/v1/api/vessels/self`);
    return near(environment?.depth?.belowTransducer?.value, 4.8, 0.161) &&
      near(environment?.water?.temperature?.value, 297.65, 0.21) &&
      near(navigation?.speedThroughWater?.value, 3.5, 0.16) && near(navigation?.speedOverGround?.value, 3.81, 0.16);
  });
  const depth = async () => (await json(`${sk}/signalk/v1/api/vessels/self/environment/depth/belowTransducer`)).value;
  const samples = new Set();
  await until("varying depth in Signal K", async () => {
    const value = await depth();
    if (near(value, 4.8, 0.161)) samples.add(value);
    return samples.size >= 3;
  });
  await setHouse(true);
  await until("voltage edit in Signal K", async () => near((await batteries())[0]?.voltage.value, 11.8, 0.041));
  await setHouse(false);
  await delay(1500);
  const before = await batteries();
  await delay(3000);
  const after = await batteries();
  assert.equal(before[0].voltage.timestamp, after[0].voltage.timestamp);
  assert.notEqual(before[1].voltage.timestamp, after[1].voltage.timestamp);
  console.log("PASS only the powered-off battery stops");
  await setHouse(true);
  sim = start("simulator");
  await until("simulator retained settings and Signal K reconnected", async () => {
    const data = await state();
    const voltage = (await batteries())[0]?.voltage;
    return data.clients > 0 && near(voltage?.value, 11.8, 0.041) && voltage.timestamp !== before[0].voltage.timestamp;
  });
  sk = start("signalk");
  await until("Signal K retained its connection after recreation", async () => near((await batteries())[0]?.voltage.value, 11.8, 0.041));
} catch (error) {
  for (const project of ["signalk", "simulator"]) console.error(compose(project, "logs", "--tail=25"));
  throw error;
} finally {
  // Try every cleanup even if one project fails, without masking a test failure.
  for (const cleanup of [
    () => compose("signalk", "down", "--volumes"),
    () => compose("simulator", "down", "--volumes"),
    () => docker("network", "rm", id),
  ]) {
    try {
      cleanup();
    } catch (error) {
      console.error("Smoke test cleanup failed:", error);
      process.exitCode = 1;
    }
  }
}
