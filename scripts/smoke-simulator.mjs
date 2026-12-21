// Exercise both shipped Compose projects with disposable data and loopback-only ports.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const image = process.argv[2];
if (!image) throw new Error("Pass the tag of a locally built simulator image");
const id = `nmea-check-${randomUUID().slice(0, 8)}`;
const root = mkdtempSync(join(tmpdir(), id));
const env = {
  ...process.env, SIM_IMAGE: image, LAB_NETWORK: id,
  SIM_DATA: join(root, "sim"), SIGNALK_DATA: join(root, "sk"),
  SIM_HTTP_BIND: "127.0.0.1:", SIGNALK_HTTP_BIND: "127.0.0.1:",
};

function docker(...args) {
  return execFileSync("docker", args, {
    env, cwd: fileURLToPath(new URL("../", import.meta.url)), encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
  }).trim();
}
function compose(project, ...args) {
  return docker("compose", "-f", `deploy/${project}/docker-compose.yml`, "-p", `${id}-${project}`, ...args);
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
async function json(url, options) {
  const response = await fetch(url, { signal: AbortSignal.timeout(3000), ...options });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

mkdirSync(env.SIM_DATA);
mkdirSync(env.SIGNALK_DATA);
// No development security file, plugin or host.docker.internal on this isolated test server.
writeFileSync(join(env.SIGNALK_DATA, "settings.json"), JSON.stringify({
  interfaces: {}, ssl: false,
  pipedProviders: [{
    id: "lab", enabled: true,
    pipeElements: [{ type: "providers/simple", options: {
      type: "NMEA2000", subOptions: { type: "ydwg02-canboatjs", host: "nmea-simulator", port: "2223" },
    } }],
  }],
}));
// Linux runners need not share either container's UID. Only these disposable
// mounts are writable; mkdtemp keeps their parent private to the runner.
chmodSync(env.SIM_DATA, 0o777);
chmodSync(env.SIGNALK_DATA, 0o777);
chmodSync(join(env.SIGNALK_DATA, "settings.json"), 0o666);

docker("network", "create", id);
try {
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
  let sk = start("signalk");
  const batteries = () => json(`${sk}/signalk/v1/api/vessels/self/electrical/batteries`);
  await until("Signal K connected over RAW TCP", async () => (await state()).clients > 0);
  await until("initial voltage", async () => (await batteries())[0]?.voltage.value === 12.74);
  const engine = () => json(`${sk}/signalk/v1/api/vessels/self/propulsion/port`);
  await until("Hyundai SeasAll S270: RPM, fuel rate, oil temperature, voltage and load", async () => {
    const port = await engine();
    return Math.round(port.revolutions?.value * 60) === 2450 &&
      Math.abs(port.fuel?.rate?.value * 3600000 - 22.5) < 0.001 &&
      port.oilTemperature?.value === 365.2 && port.alternatorVoltage?.value === 14.2 &&
      port.engineLoad?.value === 0.58;
  });
  await updateConfig(config => { config.scenario = "anchored-overnight"; });
  await until("anchored engine reports zero RPM, fuel rate and load", async () => {
    const port = await engine();
    return port.revolutions?.value === 0 && port.fuel?.rate?.value === 0 && port.engineLoad?.value === 0;
  });
  await updateConfig(config => { config.scenario = "normal"; });
  await until("DST810 depth, water temperature and speed alongside independent GPS speed", async () => {
    const { environment, navigation } = await json(`${sk}/signalk/v1/api/vessels/self`);
    return environment?.depth?.belowTransducer?.value === 4.8 &&
      environment?.water?.temperature?.value === 297.65 &&
      navigation?.speedThroughWater?.value === 3.5 && navigation?.speedOverGround?.value === 3.81;
  });
  const depth = async () => (await json(`${sk}/signalk/v1/api/vessels/self/environment/depth/belowTransducer`)).value;
  await updateConfig(config => { config.scenario = "fluctuating"; });
  const samples = new Set();
  await until("varying depth in Signal K", async () => {
    const value = await depth();
    if (value >= 4.64 && value <= 4.96) samples.add(value);
    return samples.size >= 3;
  });
  await updateConfig(config => { config.scenario = "normal"; });
  await until("manual depth restored", async () => await depth() === 4.8);
  await setHouse(true);
  await until("voltage edit in Signal K", async () => (await batteries())[0]?.voltage.value === 11.8);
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
    return data.clients > 0 && voltage?.value === 11.8 && voltage.timestamp !== before[0].voltage.timestamp;
  });
  sk = start("signalk");
  await until("Signal K retained its connection after recreation", async () => (await batteries())[0]?.voltage.value === 11.8);
} catch (error) {
  for (const project of ["signalk", "simulator"]) console.error(compose(project, "logs", "--tail=25"));
  throw error;
} finally {
  for (const project of ["signalk", "simulator"]) compose(project, "down");
  docker("network", "rm", id);
  rmSync(root, { recursive: true, force: true });
}
