import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection } from "node:net";
import { once } from "node:events";
import { test, expect } from "@playwright/test";
import { startSimulator } from "../apps/simulator/dist/server.js";

test("only the opted-in NAS relay gets a stable lab identity from health", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lab-relay-"));
  const settings = { directory, host: "127.0.0.1", httpPort: 0, tcpPort: 0 };
  async function health(bonjour?: "relay") {
    const server = await startSimulator({ ...settings, bonjour });
    try {
      return await (await fetch(`http://${settings.host}:${server.httpPort}/health`)).json();
    } finally {
      await server.close();
    }
  }
  try {
    const file = join(directory, "lab-id.txt");
    expect(await health()).toEqual({ ok: true });
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    const first = await health("relay");
    expect(first).toEqual({ ok: true, labId: (await readFile(file, "utf8")).trim() });
    expect(await health("relay")).toEqual(first);
    expect(await health()).toEqual({ ok: true });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("shutdown does not wait for Chromium to use a preconnected HTTP socket", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lab-shutdown-"));
  const host = "127.0.0.1";
  const server = await startSimulator({ directory, host, httpPort: 0, tcpPort: 0 });
  const spare = createConnection(server.httpPort, host);
  let forced = false;
  try {
    await once(spare, "connect");
    // Complete a second request so the listener has accepted the unused connection.
    const response = await fetch(`http://${host}:${server.httpPort}/health`);
    expect(await response.json()).toEqual({ ok: true });
  } finally {
    const watchdog = setTimeout(() => {
      forced = true;
      spare.destroy();
    }, 4000);
    await server.close();
    clearTimeout(watchdog);
    spare.destroy();
    await rm(directory, { recursive: true, force: true });
  }
  expect(forced, "shutdown required closing the client first").toBe(false);
});

test("instrument rows expand independently and devices are added from the library", async ({ page }) => {
  const directory = await mkdtemp(join(tmpdir(), "marine-lab-"));
  const server = await startSimulator({ directory, host: "127.0.0.1", httpPort: 0, tcpPort: 0 });
  const url = `http://127.0.0.1:${server.httpPort}`;
  const nav = (name: string) => page.getByRole("navigation").getByText(name).click();
  const noOverflow = async () => expect(await page.evaluate(() =>
    document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  try {
    await page.goto(url);
    const sensor = page.getByRole("button", { name: "Airmar DST810, source 65", exact: true });
    const depth = page.locator("#devices .readings div").filter({ hasText: "Water depth (m)" }).locator("dd");
    await expect(sensor).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator("#devices .readings:visible")).toHaveCount(0);
    await sensor.press("Enter");
    await expect(depth).toBeVisible();
    await expect(depth).toHaveText("4.8");
    await expect(page.getByRole("region", { name: "Instrument dashboard" })).toHaveCount(0);
    const switches = page.getByRole("button", { name: "CZone Control 1, source 43", exact: true });
    await switches.click();
    await expect(depth).toBeVisible();
    await expect(page.locator(".channels")).toBeVisible();
    await noOverflow();
    await expect(page.locator(".channels dt")).toHaveText(
      Array.from({ length: 16 }, (_, i) => `Channel ${i + 1}`));
    await page.getByRole("button", { name: "Edit CZone Control 1, source 43" }).click();
    await expect(page.getByRole("combobox", { name: "Channel 4", exact: true })).toHaveValue("0");
    await page.locator("#cancel").click();
    await expect(page.locator('#scenario option[value="bedtime-exception"]')).toHaveText("Anchored · channels 1–4 on");
    await page.locator("#scenario").selectOption("anchored-overnight");
    await expect(page.locator("#overlay")).toContainText("transmitted values may differ");
    await expect(sensor).toHaveAttribute("aria-expanded", "true");
    await switches.click();
    await expect(page.locator(".channels")).toBeHidden();
    await page.getByRole("button", { name: "YDEG-04, source 66", exact: true }).click();
    await page.getByRole("button", { name: "Edit YDEG-04, source 66" }).click();
    await expect(page.getByLabel("Engine speed (rpm)")).toHaveValue("2450");
    await page.locator("#cancel").click();
    await page.locator("#scenario").selectOption("bus-silent");
    await expect(page.locator("#overlay")).toContainText("The bus is silent");
    await nav("My boats");
    await page.getByText("New boat", { exact: false }).first().click();
    await page.getByLabel("Boat name").fill("Pelican");
    await page.locator("#boat-save").click();
    await expect(page.locator("#boat-name")).toHaveText("Pelican");
    await expect(page.locator("#total")).toHaveText("0");
    await page.getByRole("link", { name: "Add from Library" }).click();
    await expect(page.locator("#destination")).toHaveText("Pelican");
    const { profiles } = await (await fetch(`${url}/api/state`)).json();
    const { manufacturers } = await (await fetch(`${url}/library.json`)).json();
    await expect(page.locator(".product")).toHaveCount(Object.values(manufacturers).flatMap(Object.values).length);
    const epoch = page.locator(".product").filter({ hasText: "DP12300H" });
    await expect(epoch).toContainText("Catalog only");
    await expect(epoch.getByRole("button", { name: /to boat/ })).toHaveCount(0);
    await epoch.getByRole("button", { name: "Top", exact: true }).click();
    await epoch.locator("img").evaluate((img: HTMLImageElement) => img.decode());
    await epoch.getByRole("button", { name: /Specifications/ }).click();
    const specs = page.getByRole("dialog", { name: "DP12300H" });
    await specs.locator("summary").filter({ hasText: /^Battery$/ }).click();
    await expect(specs.getByText("300 Ah", { exact: true })).toBeVisible();
    await noOverflow();
    await specs.getByRole("button", { name: "Close" }).click();
    await page.getByLabel("Simulatable only").check();
    await expect(epoch).toHaveCount(0);
    await expect(page.locator(".product")).toHaveCount(Object.keys(profiles).filter(id => id !== "environment").length);
    await noOverflow();
    await page.getByLabel("Manufacturer", { exact: true }).selectOption("Airmar");
    await expect(page.locator(".product")).toHaveCount(2);
    await page.getByLabel("Function", { exact: true }).selectOption("Depth");
    await page.getByLabel("Search library").fill("128267");
    await expect(page.locator(".product")).toHaveCount(1);
    await page.getByRole("button", { name: "Add Airmar DST810 to boat" }).click();
    const editor = page.getByRole("dialog", { name: "Airmar DST810" });
    await expect(editor).toBeVisible();
    await expect(editor.getByLabel("Profile")).toHaveCount(0);
    await editor.getByRole("button", { name: "Add to boat" }).click();
    await expect(page.getByRole("dialog")).not.toBeVisible();
    await expect(page.locator("#simulator")).toBeVisible();
    await expect(page.locator("#total")).toHaveText("1");
    await expect(sensor).toHaveAttribute("aria-expanded", "false");
    await sensor.click();
    await expect(depth).toBeVisible();
    await expect(depth).toHaveText("4.8");
    await noOverflow();
    await nav("My boats");
    await page.getByRole("button", { name: "Clone" }).click();
    await page.locator("#boat-save").click();
    await expect(page.locator("#boat-name")).toHaveText("Pelican copy");
    await page.getByRole("switch").click();
    await expect(page.getByRole("switch")).not.toBeChecked();
    await expect(sensor).toHaveAttribute("aria-expanded", "false");
    await nav("My boats");
    await noOverflow();
    await page.locator(".boat").filter({ has: page.getByRole("heading", { name: "Pelican", exact: true }) })
      .getByRole("button", { name: "Activate" }).click();
    await expect(page.getByRole("switch")).toBeChecked();
    await nav("My boats");
    const downloaded = page.waitForEvent("download");
    await page.getByRole("button", { name: "Export" }).click();
    await page.getByRole("button", { name: "Import" }).click();
    await page.locator("#boat-file").setInputFiles(await (await downloaded).path());
    await expect(page.locator("#name")).toHaveValue("Pelican");
    await page.locator("#name").fill("Restored");
    await page.locator("#boat-save").click();
    await expect(page.locator("#boat-name")).toHaveText("Restored");
    await expect(page.getByRole("switch")).toBeChecked();
    await page.reload();
    await sensor.click();
    await expect(depth).toHaveText("4.8");
    await expect(page.locator("#boat-name")).toHaveText("Restored");
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("approved artwork and build details work offline; release checks are explicit", async ({ page }) => {
  const directory = await mkdtemp(join(tmpdir(), "lab-library-"));
  const server = await startSimulator({ directory, host: "127.0.0.1", httpPort: 0, tcpPort: 0 });
  const url = `http://127.0.0.1:${server.httpPort}`;
  try {
    let checks = 0;
    await page.route("**/api/updates", route => {
      checks++;
      return checks === 1 ? route.fulfill({ json: { latest: "2.10.0", newer: true } }) : route.fulfill({ status: 503 });
    });
    await page.goto(url);
    await expect(page.locator('#devices img[src^="/art/multisensor/front.svg"]')).toHaveJSProperty("complete", true);
    await page.getByRole("navigation").getByText("Device library").click();
    const card = page.locator(".product").filter({ hasText: "SmartShunt 500A" });
    for (const view of ["Top", "Back", "Front"]) {
      await card.getByRole("button", { name: view, exact: true }).click();
      await expect(card.locator("img")).toHaveAttribute("src", new RegExp(`^/art/battery/${view.toLowerCase()}\\.svg\\?v=`));
      await card.locator("img").evaluate((img: HTMLImageElement) => img.decode());
    }
    expect((await fetch(`${url}/art/battery/left.svg`)).status).toBe(404);
    expect((await fetch(`${url}/api/updates`, { method: "POST" })).status).toBe(403);
    await page.getByRole("button", { name: "About & updates" }).click();
    await expect(page.locator("#library-commit")).toHaveAttribute("href", /\/commit\/[a-f0-9]{40}$/);
    await expect(page.locator("#installed")).toContainText("Version");
    expect(checks).toBe(0);
    await page.locator("#check-updates").click();
    await expect(page.locator("#release-status")).toContainText("2.10.0 is available");
    await page.locator("#check-updates").click();
    await expect(page.locator("#release-status")).toContainText("offline");
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an explicitly configured simulator password still protects the UI and API", async () => {
  const directory = await mkdtemp(join(tmpdir(), "nmea-protected-"));
  const password = randomUUID();
  const server = await startSimulator({ directory, host: "127.0.0.1", password, httpPort: 0, tcpPort: 0 });
  try {
    const url = `http://127.0.0.1:${server.httpPort}`;
    const headers = { Authorization: `Basic ${Buffer.from(`admin:${password}`).toString("base64")}` };
    for (const path of ["/", "/api/state", "/api/version", "/art/wind/front.svg"]) {
      expect((await fetch(url + path)).status).toBe(401);
      expect((await fetch(url + path, { headers })).status).toBe(200);
    }
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("adds a YDEG-04 engine gateway alongside an existing generic ECU with a separate engine instance", async ({ page }) => {
  const directory = await mkdtemp(join(tmpdir(), "nmea-ydeg-"));
  const server = await startSimulator({ directory, host: "127.0.0.1", httpPort: 0, tcpPort: 0 });
  try {
    const url = `http://127.0.0.1:${server.httpPort}`;
    const state = await (await fetch(`${url}/api/state`)).json();
    state.config.devices = [state.profiles.engine.template];
    const response = await fetch(`${url}/api/state`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(state),
    });
    expect(response.ok).toBe(true);
    await page.goto(url);
    await page.getByRole("link", { name: "Add from Library" }).click();
    await page.getByRole("button", { name: "Add Yacht Devices YDEG-04 to boat" }).click();
    await expect(page.getByRole("dialog")).toContainText("PROTOCOLS=HYUNDAI · ENGINE_CAN_SPEED=500");
    await expect(page.getByLabel("Instance", { exact: true })).toHaveValue("1");
    await page.getByLabel("Fuel rate (L/h)").fill("19.8");
    await page.getByLabel("Engine load (%)").fill("51");
    await page.locator("#save").click();
    await expect(page.locator("#total")).toHaveText("2");
    await page.reload();
    const card = page.getByRole("listitem").filter({ hasText: "YDEG-04" });
    await card.locator(".device-toggle").click();
    await expect(card.locator(".pgn-groups")).toBeVisible();
    await expect(card.locator(".readings dd")).toHaveText(["2450", "92", "14.2", "19.8", "51"]);
    const dynamic = card.getByRole("region", { name: "PGN 127489 Engine Parameters, Dynamic" });
    await expect(dynamic).toContainText("Instance 1 · Every 1000 ms");
    await expect(dynamic.locator("dt")).toHaveText(["Oil temperature (°C)", "Battery voltage (V)", "Fuel rate (L/h)", "Engine load (%)"]);
    await expect(card).toContainText("HYUNDAI · 500 kbit/s");
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("installer and channel labels are saved, shown with their PGNs and sent on request", async ({ page }) => {
  const directory = await mkdtemp(join(tmpdir(), "lab-labels-"));
  const settings = { directory, host: "127.0.0.1", httpPort: 0, tcpPort: 0 };
  let server = await startSimulator(settings);
  try {
    await page.goto(`http://127.0.0.1:${server.httpPort}`);
    const shunt = page.getByRole("listitem").filter({ hasText: "SmartShunt 500A" }).filter({ hasText: "SRC 21" });
    await shunt.locator(".device-toggle").click();
    await expect(shunt.getByRole("region", { name: "PGN 127508 Battery Status" }).locator("dt"))
      .toHaveText(["Voltage (V)", "Current (A)", "Temperature (°C)"]);
    const identity = shunt.getByRole("region", { name: "Identity and labels" });
    await expect(identity).toContainText("PGN 126998");
    await expect(identity).toContainText("Installer labelNot set");
    await shunt.getByRole("button", { name: /^Edit/ }).click();
    await page.getByLabel("Installer label").fill("  House bank ");
    await page.locator("#save").click();
    await expect(page.getByRole("dialog")).not.toBeVisible();
    await expect(identity).toContainText("Installer labelHouse bank");

    const bank = page.getByRole("listitem").filter({ hasText: "CZone Control 1" });
    await bank.locator(".device-toggle").click();
    await bank.getByRole("button", { name: /^Edit/ }).click();
    await expect(page.getByRole("heading", { name: "PGN 127501 · Binary Switch Bank Status" })).toBeVisible();
    await page.getByLabel("Channel 2 label").fill("Anchor Light");
    await page.getByLabel("Channel 7 label").fill("Bilge Pump");
    await page.locator("#save").click();
    await expect(page.getByRole("dialog")).not.toBeVisible();
    await expect(bank.locator(".channels dt").nth(1)).toHaveText("Channel 2Anchor Light");
    await expect(bank.getByRole("region", { name: "Identity and labels" })).toContainText("2 channels named");

    await page.locator("#traffic").click();
    const battery = page.locator("#recent tr").filter({ hasText: "Battery Status" }).first();
    await expect(battery).toContainText("Voltage (V), Current (A), Temperature (°C)");
    await expect(page.locator("#recent tr").filter({ hasText: "Binary Switch Bank Status" }).first())
      .toContainText("Channels 1–16");
    await page.locator("#network").getByRole("button", { name: "Close" }).click();

    await page.goto("about:blank");
    await server.close();
    server = await startSimulator(settings);
    const client = createConnection(server.tcpPort, settings.host);
    let traffic = "";
    client.on("data", bytes => { traffic += bytes; });
    try {
      await once(client, "connect");
      client.write("18EA150E 16 F0 01\r\n18EA2B0E 0C FC 01\r\n");
      await expect.poll(() => traffic).toMatch(/R 19F01615 /);
      await expect.poll(() => traffic).toMatch(/R 19FC0C2B /);
    } finally {
      client.destroy();
    }
    const { config } = await (await fetch(`http://127.0.0.1:${server.httpPort}/api/state`)).json();
    expect(config.devices).toContainEqual(expect.objectContaining({ src: 21, label: "House bank" }));
    expect(config.devices).toContainEqual(expect.objectContaining({
      role: "switch", channelLabels: { ch2: "Anchor Light", ch7: "Bilge Pump" },
    }));
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a STAR-Power is added, its channels named and switched, and reports over VE.Can registers", async ({ page }) => {
  const directory = await mkdtemp(join(tmpdir(), "lab-star-"));
  const server = await startSimulator({ directory, host: "127.0.0.1", httpPort: 0, tcpPort: 0 });
  const client = createConnection(server.tcpPort, "127.0.0.1");
  let traffic = "";
  client.on("data", bytes => { traffic += bytes; });
  try {
    await once(client, "connect");
    await page.goto(`http://127.0.0.1:${server.httpPort}`);
    await page.getByRole("link", { name: "Add from Library" }).click();
    await page.getByRole("button", { name: "Add Safiery STAR-Power to boat" }).click();
    await expect(page.getByRole("dialog")).toContainText("No 127501 switch bank is sent");
    await expect(page.getByRole("combobox", { name: "Channel 1 (30 A)", exact: true }).locator("option")).toHaveText(["Off", "On"]);
    await page.getByRole("combobox", { name: "Channel 1 (30 A)", exact: true }).selectOption("1");
    await page.getByLabel("Channel 8 (10 A) label").fill("Galley");
    await page.getByLabel("Channel 8 dimming (%)").fill("40");
    await page.locator("#save").click();
    await expect(page.getByRole("dialog")).not.toBeVisible();
    const card = page.getByRole("listitem").filter({ hasText: "STAR-Power" });
    await card.locator(".device-toggle").click();
    const registers = card.getByRole("region", { name: "PGN 61184 Proprietary, Addressed (Victron VREG)" });
    await expect(registers).toContainText("Every 5000 ms");
    await expect(registers.locator("dt").first()).toHaveText("Channel 1 (30 A)");
    await expect(registers.locator("dd").first()).toHaveText("On");
    await expect(registers.locator("dt").nth(7)).toHaveText("Channel 8 (10 A)Galley");
    await expect(card.getByRole("region", { name: "Identity and labels" })).toContainText("1 channel named");
    // Channel 1 on (status 0x09) and channel 8 at 40 % from source 75.
    await expect.poll(() => traffic).toContain("R 1CEFFF4B 66 99 07 DF 00 09 00 00");
    await expect.poll(() => traffic).toContain("R 1CEFFF4B 66 99 08 DF 07 28 02 00");
    // A GX turning channel 2 on: 0xDF08 addressed to source 75.
    client.write("1CEF4B0E 66 99 08 DF 01 FF 01 00\r\n");
    await expect.poll(() => traffic).toContain("R 1CEFFF4B 66 99 07 DF 01 09 00 00");
    await expect(registers.locator("dd").nth(1)).toHaveText("On");
    await page.locator("#traffic").click();
    await expect(page.locator("#recent tr").filter({ hasText: "Victron VREG" }).first())
      .toContainText("Channels 1–12, dimming 7–12");
  } finally {
    client.destroy();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Victron chargers allocate whole channel ranges alongside the two shunts", async ({ page }) => {
  const directory = await mkdtemp(join(tmpdir(), "lab-chargers-"));
  const server = await startSimulator({ directory, host: "127.0.0.1", httpPort: 0, tcpPort: 0 });
  try {
    await page.goto(`http://127.0.0.1:${server.httpPort}`);
    const choose = async (name: RegExp, instance: number) => {
      await page.getByRole("link", { name: "Add from Library" }).click();
      await page.getByRole("button", { name }).click();
      await expect(page.getByLabel("First instance")).toHaveValue(String(instance));
    };
    const add = async () => {
      await page.locator("#save").click();
      await expect(page.locator("#simulator")).toBeVisible();
    };
    await choose(/Add Victron Energy SmartSolar MPPT 100\/30/, 2);
    await page.getByLabel("PV input (V)").fill("38.25");
    await add();
    await choose(/Add Victron Energy Orion XS/, 4);
    await page.getByLabel("First instance").fill("3");
    await page.locator("#save").click();
    await expect(page.locator("#problem")).toContainText("unique");
    await page.getByLabel("First instance").fill("4");
    await add();
    await choose(/Add Victron Energy Smart IP43/, 6);
    await expect(page.getByLabel("First instance")).toHaveAttribute("max", "250");
    await page.getByLabel("Bank 1 (A)").fill("30");
    await page.locator("#save").click();
    await expect(page.locator("#problem")).toContainText("30 A");
    await page.getByLabel("Bank 1 (A)").fill("24");
    await add();
    await page.reload();
    const solar = page.getByRole("listitem").filter({ hasText: "SmartSolar MPPT 100/30" });
    await expect(solar).toContainText("Instances 2–3");
    await solar.locator(".device-toggle").click();
    const pv = solar.getByRole("region", { name: "PGN 127508 Battery Status" }).nth(1);
    await expect(pv).toContainText("Instance 3");
    await expect(pv).toContainText("38.25");
    await expect(solar.getByRole("region", { name: "PGN 127506 DC Detailed Status" }).nth(1)).toContainText("DC type: Solar cell");
    await solar.getByRole("button", { name: /Duplicate/ }).click();
    await expect(page.getByLabel("First instance")).toHaveValue("9");
    await page.locator("#cancel").click();
    await expect(page.locator("#total")).toHaveText("13");
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("passwordless device management persists, emits RAW updates and rejects stale changes", async ({ page }) => {
  const directory = await mkdtemp(join(tmpdir(), "nmea-manager-"));
  const settings = { directory, host: "127.0.0.1", httpPort: 0, tcpPort: 0 };
  let server = await startSimulator(settings);
  const url = () => `http://127.0.0.1:${server.httpPort}`;
  const client = createConnection(server.tcpPort, settings.host);
  let traffic = "";
  client.on("data", bytes => { traffic += bytes; });
  try {
    await once(client, "connect");
    expect((await fetch(`${url()}/api/state`)).status).toBe(200);
    await page.goto(url());
    const state = () => page.evaluate(async () => (await fetch("/api/state")).json());
    const initial = await state();
    await expect(page.locator("#clients")).toHaveText("1");
    await expect(page.locator("#total")).toHaveText("10");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.getByRole("button", { name: "Airmar DST810, source 65", exact: true }).click();
    await page.locator("#scenario").selectOption({ label: "Gentle fluctuations" });
    const depth = page.locator('dd[data-src="65"][data-field="depth"]');
    await expect(depth).toBeVisible();
    await expect(depth).toHaveText(/^\d/);
    const firstDepth = await depth.innerText();
    await expect(depth).not.toHaveText(firstDepth, { timeout: 8000 });
    await page.getByRole("button", { name: "Edit Airmar DST810, source 65" }).click();
    await expect(page.getByLabel("Water depth (m)")).toHaveValue("4.8");
    await page.locator("#cancel").click();
    await page.locator("#scenario").selectOption("normal");
    await expect(page.locator("#overlay")).toBeEmpty();
    expect((await state()).config).toEqual(initial.config);
    await page.getByRole("button", { name: "SmartShunt 500A, source 21", exact: true }).click();
    await page.getByRole("button", { name: "Edit SmartShunt 500A, source 21" }).click();
    await page.getByLabel("Voltage (V)").fill("11.8");
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByRole("dialog")).not.toBeVisible();
    await expect.poll(() => traffic).toContain("R 19F21415 00 9C 04");
    expect(await page.evaluate(async body => (await fetch("/api/state", {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    })).status, initial)).toBe(409);
    await page.getByRole("switch", { name: /source 21$/ }).click();
    await expect(page.getByRole("switch", { name: /source 21$/ })).not.toBeChecked();
    await page.getByRole("button", { name: /Duplicate .*source 21$/ }).click();
    await page.getByRole("button", { name: "Duplicate device", exact: true }).click();
    await expect(page.locator("#total")).toHaveText("11");
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole("button", { name: "SmartShunt 500A, source 23", exact: true }).click();
    await page.getByRole("button", { name: /Remove .*source 23$/ }).click();
    await page.getByRole("button", { name: "Remove device", exact: true }).click();
    await expect(page.locator("#total")).toHaveText("10");
    await page.getByRole("link", { name: "Add from Library" }).click();
    await page.getByRole("button", { name: "Add Airmar DST810 to boat" }).click();
    await page.getByLabel("Water depth (m)").fill("12.34");
    await page.getByLabel("Water temperature (°C)").fill("18.5");
    await page.getByLabel("Speed through water (kn)").fill("5.6");
    await page.locator("#save").click();
    await expect(page.locator("#total")).toHaveText("11");
    await expect(page.getByRole("switch", { name: "Power Airmar DST810, source 71" })).toBeChecked();
    await page.locator("#scenario").selectOption("bus-silent");
    await expect(page.locator("#overlay")).toContainText("Scenario active");
    await page.goto("about:blank");
    await server.close();
    server = await startSimulator(settings);
    await page.goto(url());
    await expect(page.locator("#scenario")).toHaveValue("bus-silent");
    expect((await state()).config.devices).toContainEqual(expect.objectContaining({
      src: 21, online: false, values: expect.objectContaining({ voltage: 11.8 }),
    }));
    expect((await state()).config.devices).toContainEqual(expect.objectContaining({
      role: "multisensor", src: 71, instance: 1, values: { depth: 12.34, temperature: 18.5, speed: 5.6 },
    }));
  } finally {
    client.destroy();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
