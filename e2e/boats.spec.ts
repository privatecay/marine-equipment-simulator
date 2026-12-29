import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { startSimulator } from "../apps/simulator/dist/server.js";

const host = "127.0.0.1";
let directory: string;
let server: Awaited<ReturnType<typeof startSimulator>> | undefined;

test.beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "nmea-boats-"));
});
test.afterEach(async () => {
  await server?.close();
  server = undefined;
  await rm(directory, { recursive: true, force: true });
});

async function start() {
  await server?.close();
  server = await startSimulator({ directory, host, httpPort: 0, tcpPort: 0 });
  return state();
}

function url() {
  return `http://${host}:${server!.httpPort}/api/state`;
}

async function state() {
  const response = await fetch(url());
  expect(response.status).toBe(200);
  return response.json();
}

function put(body: unknown) {
  return fetch(url(), {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
}

async function change(current: { revision: number }, boat: unknown) {
  const response = await put({ revision: current.revision, boat });
  expect(response.status).toBe(200);
  const next = await response.json();
  expect(next.revision).toBe(current.revision + 1);
  return next;
}

test("migrates one saved configuration and persists the active boat, names and independent configs", async () => {
  const legacy = { revision: 37, config: { scenario: "bus-silent", devices: [] } };
  const file = join(directory, "devices.json");
  await writeFile(file, JSON.stringify(legacy));
  const original = await start();
  expect(original).toMatchObject({ revision: 38, config: { devices: [] } });
  expect(original.config).not.toHaveProperty("scenario");
  expect(original.activeBoat).toEqual(expect.any(String));
  expect(original.boats).toEqual([{ id: original.activeBoat, name: "My Boat" }]);
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual(legacy);

  const empty = await change(original, { action: "create", name: "  Tender  " });
  expect(empty.config).toEqual({ devices: [] });
  expect(empty.activeBoat).not.toBe(original.activeBoat);
  expect(empty.boats).toEqual([...original.boats, { id: empty.activeBoat, name: "Tender" }]);
  const renamed = await change(empty, { action: "rename", name: "  TENDER " });
  expect(renamed.activeBoat).toBe(empty.activeBoat);
  expect(renamed.boats[1]).toEqual({ id: empty.activeBoat, name: "TENDER" });

  const config = { devices: [original.profiles.battery.template] };
  const imported = await change(renamed, { action: "import", name: "Survey", config });
  expect(imported.config).toEqual(config);
  expect(imported.boats).toEqual([...renamed.boats, { id: imported.activeBoat, name: "Survey" }]);
  const restored = await start();
  expect(restored).toMatchObject({ revision: imported.revision, activeBoat: imported.activeBoat, config });
  expect(restored.boats).toEqual(imported.boats);
  const first = await change(restored, { action: "activate", id: original.activeBoat });
  expect(first.config).toEqual({ devices: [] });
  const deleted = await change(first, { action: "delete" });
  expect(deleted.boats).toEqual(imported.boats.slice(1));
  expect(deleted.activeBoat).toBe(empty.activeBoat);
  expect(deleted.config).toEqual(empty.config);
  expect((await start()).boats).toEqual(deleted.boats);
});

test("saved and imported S270 engines load as the YDEG-04 gateway that sends their data", async () => {
  const gateway = (await start()).profiles["yacht-devices-ydeg-04"].template;
  await server!.close();
  server = undefined;
  const engine = { ...gateway, role: "s270", modelId: "Hyundai SeasAll S270", label: "Port engine" };
  const config = { devices: [engine] };
  await writeFile(join(directory, "devices.json"), JSON.stringify({
    revision: 4, activeBoat: "a", boats: [{ id: "a", name: "Old", config }],
  }));
  const loaded = await start();
  const upgraded = { ...engine, role: "yacht-devices-ydeg-04", modelId: "YDEG-04" };
  expect(loaded.config.devices).toEqual([upgraded]);
  const imported = await change(loaded, { action: "import", name: "Exported", config });
  expect(imported.config.devices).toEqual([upgraded]);
});

test("rejects invalid actions and serializes competing boat and configuration writes", async () => {
  const initial = await start();
  const { revision, config } = initial;
  for (const boat of [
    null, [], { action: "unknown" }, { action: "delete" }, { action: "activate", id: "missing" },
    { action: "create", name: "  " }, { action: "rename", name: 9 }, { action: "rename", name: "x".repeat(61) },
    { action: "clone", name: "  mY BOAT " }, { action: "create", name: "Test", config },
    { action: "import", name: "Test" }, { action: "import", name: "Test", config: { ...config, extra: true } },
    { action: "import", name: "Test", config: { ...config, devices: [config.devices[0], config.devices[0]] } },
  ]) {
    expect((await put({ revision, boat })).status).toBe(400);
  }
  const boat = { action: "create", name: "x".repeat(60) };
  expect((await put({ revision, config, boat })).status).toBe(400);
  expect((await put({ boat })).status).toBe(400);
  expect((await state()).revision).toBe(revision);

  const responses = await Promise.all([put({ revision, boat }), put({ revision, boat })]);
  expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
  const created = await state();
  expect(created.revision).toBe(revision + 1);
  expect(created.boats).toHaveLength(2);
  expect((await put(initial)).status).toBe(409);
  for (const invalid of [{ action: "rename", name: "MY BOAT" }, { action: "delete", id: initial.activeBoat }]) {
    expect((await put({ revision: created.revision, boat: invalid })).status).toBe(400);
  }
  expect((await state()).boats).toEqual(created.boats);
});

test("the simulator's boat dropdown switches boats and reaches every boat action", async ({ page }) => {
  await start();
  await page.goto(`http://${host}:${server!.httpPort}`);
  const boat = page.getByLabel("Active boat");
  const menu = page.getByRole("button", { name: "Manage boats" });
  const manage = async (action: string) => {
    await menu.click();
    await page.getByRole("button", { name: action, exact: true }).click();
  };
  const noOverflow = async () => expect(await page.evaluate(() =>
    document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await expect(page.getByRole("navigation").getByRole("link")).toHaveText(["Simulator", "Library", "NMEA 2000"]);
  await expect(boat.locator("option:checked")).toHaveText("My Boat");
  await menu.click();
  await expect(menu).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("button", { name: "Clone boat" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete boat" })).toHaveCount(0);
  await noOverflow();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("button", { name: "Clone boat" })).toBeHidden();

  await manage("New boat");
  await page.getByLabel("Boat name").fill("Pelican");
  await page.locator("#boat-save").click();
  await expect(boat.locator("option:checked")).toHaveText("Pelican");
  await expect(page.locator("#total")).toHaveText("0");
  await page.getByRole("link", { name: "Add from Library" }).click();
  await page.getByRole("button", { name: "Add Airmar DST810 to boat" }).click();
  await expect(page.locator("#total")).toHaveText("1");
  await page.getByRole("navigation").getByText("Simulator").click();

  await manage("Clone boat");
  await expect(page.locator("#name")).toHaveValue("Pelican copy");
  await page.locator("#boat-save").click();
  await expect(boat.locator("option:checked")).toHaveText("Pelican copy");
  await expect(boat.locator("option")).toHaveText(["My Boat", "Pelican", "Pelican copy"]);
  // An open instrument belongs to its boat, so switching boats returns to the list.
  await page.getByRole("link", { name: "Airmar DST810, source 65", exact: true }).click();
  const power = page.locator("#instrument").getByRole("switch");
  await power.click();
  await expect(power).not.toBeChecked();
  await boat.selectOption({ label: "Pelican" });
  await expect(page).toHaveURL(/#simulator$/);
  await expect(page.locator("#devices")).toBeVisible();
  await expect(page.getByRole("switch")).toBeChecked();
  await noOverflow();

  await manage("Rename boat");
  await expect(page.locator("#name")).toHaveValue("Pelican");
  await page.locator("#name").fill("Pelican II");
  await page.locator("#boat-save").click();
  await expect(boat.locator("option:checked")).toHaveText("Pelican II");

  const downloaded = page.waitForEvent("download");
  await manage("Export boat");
  await manage("Import boat");
  await page.locator("#boat-file").setInputFiles(await (await downloaded).path());
  await expect(page.locator("#name")).toHaveValue("Pelican II");
  await page.locator("#name").fill("Restored");
  await page.locator("#boat-save").click();
  await expect(boat.locator("option:checked")).toHaveText("Restored");
  await expect(page.getByRole("switch")).toBeChecked();

  await manage("Delete boat");
  await expect(page.locator("#boat-info")).toContainText("Permanently remove Restored");
  await page.locator("#boat-save").click();
  await expect(boat.locator("option")).toHaveText(["My Boat", "Pelican II", "Pelican copy"]);
  await page.reload();
  await expect(boat.locator("option")).toHaveText(["My Boat", "Pelican II", "Pelican copy"]);
  expect((await state()).boats.map((b: { name: string }) => b.name)).toEqual(["My Boat", "Pelican II", "Pelican copy"]);
});

test("clones start fresh and RAW switch commands follow the active boat across one TCP connection", async () => {
  const initial = await start();
  const battery = { ...initial.profiles.battery.template, periodMs: 60000 };
  const bank = initial.profiles.switch.template;
  initial.config = { devices: [battery, bank] };
  const response = await put(initial);
  expect(response.status).toBe(200);
  const original = await response.json();
  expect(original.revision).toBe(initial.revision + 1);
  await expect.poll(async () => (await state()).liveReadings[battery.src]).toBeDefined();
  const copy = await change(original, { action: "clone", name: "Backup" });
  expect(copy.activeBoat).not.toBe(original.activeBoat);
  expect(copy.config).toEqual(original.config);
  expect(copy.liveReadings).toEqual({});
  await expect.poll(async () => (await state()).liveReadings[battery.src]).toBeDefined();

  const empty = await change(copy, { action: "create", name: "Empty" });
  const client = createConnection(server!.tcpPort, host);
  try {
    await once(client, "connect");
    const selected = await change(empty, { action: "activate", id: copy.activeBoat });
    expect(selected.clients).toBe(1);
    expect(selected.liveReadings).toEqual({});
    const before = bank.values.ch1;
    client.write(`0DF20E0E 00 ${before ? "FC" : "FD"} FF FF FF FF FF FF\r\n`);
    await expect.poll(async () => (await state()).revision).toBe(selected.revision + 1);
    expect((await put(selected)).status).toBe(409);
    const saved = await state();
    expect(saved.config.devices[1].values.ch1).toBe(1 - before);
    const first = await change(saved, { action: "activate", id: original.activeBoat });
    expect(first.clients).toBe(1);
    expect(first.config).toEqual(original.config);
    expect(first.liveReadings).toEqual({});
  } finally {
    client.destroy();
  }
  const restored = await change(await start(), { action: "activate", id: copy.activeBoat });
  expect(restored.config.devices[1].values.ch1).toBe(1 - bank.values.ch1);
});
