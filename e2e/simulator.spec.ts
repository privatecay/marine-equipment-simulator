import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection } from "node:net";
import { once } from "node:events";
import { test, expect, type Locator } from "@playwright/test";
import { startSimulator } from "../apps/simulator/dist/server.js";

// Live readings fluctuate around the saved values. Each expectation is [saved value, largest swing].
const near = (cells: Locator, expected: [number, number][]) => expect.poll(async () => {
  const shown = (await cells.allInnerTexts()).map(Number);
  return shown.length === expected.length && expected.every(([value, swing], i) => Math.abs(shown[i]! - value) <= swing);
}).toBe(true);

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

test("the theme follows the system until light or dark is chosen, at desktop and phone widths", async ({ page }) => {
  const directory = await mkdtemp(join(tmpdir(), "lab-theme-"));
  const server = await startSimulator({ directory, host: "127.0.0.1", httpPort: 0, tcpPort: 0 });
  const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
  const choice = (name: string) => page.getByRole("button", { name: `${name} theme` });
  try {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto(`http://127.0.0.1:${server.httpPort}`);
    expect(await theme()).toBe("dark");
    await expect(choice("System")).toHaveAttribute("aria-pressed", "true");
    await choice("Light").click();
    expect(await theme()).toBe("light");
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.reload();
    expect(await theme()).toBe("light");
    await expect(choice("Light")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("navigation").getByRole("link")).toHaveText(["Simulator", "Library", "NMEA 2000"]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await choice("System").click();
    expect(await theme()).toBe("dark");
    await page.emulateMedia({ colorScheme: "light" });
    await expect.poll(theme).toBe("light");
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("instruments open on their own page and library devices are added in one step", async ({ page }) => {
  const directory = await mkdtemp(join(tmpdir(), "equip-sim-"));
  const server = await startSimulator({ directory, host: "127.0.0.1", httpPort: 0, tcpPort: 0 });
  const url = `http://127.0.0.1:${server.httpPort}`;
  const noOverflow = async () => expect(await page.evaluate(() =>
    document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  try {
    await page.goto(url);
    const sensor = page.getByRole("link", { name: "DST XXX, source 65", exact: true });
    const depth = page.locator("#instrument .readings div").filter({ hasText: "Water depth (m)" }).locator("dd");
    await expect(page.locator(".readings:visible")).toHaveCount(0);
    await sensor.press("Enter");
    await expect(page).toHaveURL(/#device\/65$/);
    await expect(page.getByRole("heading", { name: "DST XXX", level: 2 })).toBeFocused();
    await expect(page.locator("#devices")).toBeHidden();
    await near(depth, [[4.8, 0.161]]);
    await noOverflow();
    await page.goBack();
    await expect(page.locator("#devices")).toBeVisible();
    await expect(sensor).toBeFocused();
    await expect(page.locator(".readings:visible")).toHaveCount(0);

    await page.getByRole("link", { name: "C1 (80-911-0120-00), source 43", exact: true }).click();
    await expect(page.locator(".channels")).toBeVisible();
    await noOverflow();
    await expect(page.locator(".channels dt")).toHaveText(
      Array.from({ length: 18 }, (_, i) => `Channel ${i + 1}`));
    await page.getByRole("button", { name: "Edit C1 (80-911-0120-00), source 43" }).click();
    await expect(page.getByRole("combobox", { name: "Channel 4", exact: true })).toHaveValue("1");
    await page.locator("#cancel").click();
    await expect(page.locator("#overlay")).toContainText("Live readings fluctuate gently around the saved readings");
    await page.getByRole("link", { name: "Instruments", exact: true }).click();
    await expect(page).toHaveURL(/#simulator$/);
    await expect(page.locator(".channels")).toBeHidden();

    // Instrument routes work when opened directly and fall back when the device is gone.
    await page.goto(`${url}/#device/66`);
    await page.getByRole("button", { name: "Edit YDEG-04, source 66" }).click();
    await expect(page.getByLabel("Engine speed (rpm)")).toHaveValue("2450");
    await page.locator("#cancel").click();
    await page.goto(`${url}/#device/200`);
    await expect(page.locator("#feedback")).toHaveText("That instrument is no longer on this boat");
    await expect(page).toHaveURL(/#simulator$/);
    await expect(page.locator("#devices")).toBeVisible();

    await page.getByRole("button", { name: "Manage boats" }).click();
    await page.getByRole("button", { name: "New boat" }).click();
    await page.getByLabel("Boat name").fill("Pelican");
    await page.locator("#boat-save").click();
    await expect(page.getByLabel("Active boat").locator("option:checked")).toHaveText("Pelican");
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
    const add = page.getByRole("button", { name: "Add Airmar DST810 to boat" });
    await add.click();
    await expect(page.locator("#feedback")).toContainText("Added DST XXX (source 65) to Pelican.");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.locator("#library")).toBeVisible();
    await add.click();
    await expect(page.locator("#feedback")).toContainText("Added DST XXX (source 66) to Pelican.");
    await expect(page.locator("#total")).toHaveText("2");
    await noOverflow();
    await page.getByRole("link", { name: "Configure DST XXX, source 66" }).click();
    await expect(page).toHaveURL(/#device\/66$/);
    await near(depth, [[4.8, 0.161]]);
    await page.getByRole("link", { name: "Instruments", exact: true }).click();
    await page.getByRole("button", { name: "Remove DST XXX, source 66" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page).toHaveURL(/#simulator$/);
    await expect(page.locator("#total")).toHaveText("1");
    await expect(page.locator("#feedback")).toContainText("Removed DST XXX (source 66)");
    await noOverflow();
    await expect(sensor).toBeVisible();
    await page.reload();
    await sensor.click();
    await near(depth, [[4.8, 0.161]]);
    await expect(page.getByLabel("Active boat").locator("option:checked")).toHaveText("Pelican");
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
    await page.getByRole("navigation").getByText("Library", { exact: true }).click();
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
    await expect(page.locator("#total")).toHaveText("2");
    await page.locator("#feedback").getByRole("link", { name: /^Configure YDEG-04/ }).click();
    await page.getByRole("button", { name: /^Edit YDEG-04/ }).click();
    await expect(page.getByRole("dialog")).toContainText("PROTOCOLS=HYUNDAI · ENGINE_CAN_SPEED=500");
    await expect(page.getByLabel("Instance", { exact: true })).toHaveValue("1");
    await page.getByLabel("Fuel rate (L/h)").fill("19.8");
    await page.getByLabel("Coolant temperature (°C)").fill("81.5");
    await page.locator("#save").click();
    await expect(page.getByRole("dialog")).not.toBeVisible();
    await page.reload();
    await expect(page).toHaveURL(/#device\/\d+$/);
    const card = page.locator("#instrument");
    await expect(card.locator(".pgn-groups")).toBeVisible();
    await near(card.locator(".readings dd"), [[2450, 55], [81.5, 0.61], [14.2, 0.041], [19.8, 1.21]]);
    const dynamic = card.getByRole("region", { name: "PGN 127489 Engine Parameters, Dynamic" });
    await expect(dynamic).toContainText("Instance 1 · Every 500 ms");
    await expect(dynamic.locator("dt")).toHaveText(["Coolant temperature (°C)", "Battery voltage (V)", "Fuel rate (L/h)"]);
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
    await page.getByRole("link", { name: "SmartShunt 500A, source 21", exact: true }).click();
    const shunt = page.locator("#instrument");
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

    await page.goBack();
    await page.getByRole("link", { name: /^C1 \(80-911-0120-00\), source/ }).click();
    const bank = page.locator("#instrument");
    await bank.getByRole("button", { name: /^Edit/ }).click();
    await expect(page.getByRole("heading", { name: "PGN 127501 · Binary Switch Bank Status" })).toBeVisible();
    await page.getByLabel("Channel 2 label").fill("Anchor Light");
    await page.getByLabel("Channel 7 label").fill("Bilge Pump");
    await page.locator("#save").click();
    await expect(page.getByRole("dialog")).not.toBeVisible();
    await expect(bank.locator(".channels dt").nth(1)).toHaveText("Channel 2Anchor Light");
    await expect(bank.getByRole("region", { name: "Identity and labels" })).toContainText("2 channels named");

    // The network view breaks each message into one row per field, named by its sender.
    await page.getByRole("navigation").getByText("NMEA 2000").click();
    await expect(page.locator("#network .network-panel")).toBeVisible();
    const rows = page.locator("#network .network-rows tr");
    await page.getByLabel("Filter messages").fill("src:21 field:voltage");
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("Victron Energy");
    await expect(rows).toContainText("House bank");
    await expect(rows).toContainText("127508Battery Status");
    await expect(rows.locator(".network-value")).toHaveText(/^1\d\.\d+ V$/);
    await page.getByLabel("Filter messages").fill("");
    await page.getByLabel("PGN filter").selectOption("127501");
    await expect(rows.filter({ hasText: "Indicator18" })).toHaveCount(1);
    await expect(rows.filter({ hasText: "Indicator16" })).toHaveCount(0);
    await page.getByLabel("Show unavailable fields").check();
    await expect(rows.filter({ hasText: "Indicator16" }).locator(".network-value")).toHaveText("Not available");
    await page.getByRole("button", { name: "Clear filters" }).click();
    await page.getByLabel("Filter messages").fill('pgn:130060 "anchor light"');
    await expect(rows.filter({ hasText: "Label" }).locator(".network-value")).toHaveText("Anchor Light", { timeout: 8000 });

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
    await page.getByRole("link", { name: /^Configure STAR-Power/ }).click();
    await page.getByRole("button", { name: /^Edit STAR-Power/ }).click();
    await expect(page.getByRole("dialog")).toContainText("No 127501 switch bank is sent");
    await expect(page.getByRole("combobox", { name: "Channel 1 (30 A)", exact: true }).locator("option")).toHaveText(["Off", "On"]);
    await page.getByRole("combobox", { name: "Channel 1 (30 A)", exact: true }).selectOption("1");
    await page.getByLabel("Channel 8 (10 A) label").fill("Galley");
    await page.getByLabel("Channel 8 dimming (%)").fill("40");
    await page.locator("#save").click();
    await expect(page.getByRole("dialog")).not.toBeVisible();
    const card = page.locator("#instrument");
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
    // The instrument's page lists what it sends and what is addressed to it, such as a client's command.
    const own = page.locator(".instrument-traffic");
    await expect(own.getByLabel("Source filter")).toHaveCount(0);
    await expect(own.locator(".network-rows")).toContainText("Register Id");
    await expect(own.locator(".network-rows")).not.toContainText("BEP Marine 2");
    await own.getByRole("button", { name: "Message log" }).click();
    await own.getByLabel("Filter messages").fill("src:14");
    const addressed = own.locator(".network-rows tr.group-start").first();
    await expect(addressed).toContainText("From TCP client");
    await expect(addressed).toContainText("To 75");
    // The NMEA 2000 page shows the whole network, with its own filters.
    await page.getByRole("navigation").getByText("NMEA 2000").click();
    await expect(page.locator(".instrument-traffic .network-panel")).toHaveCount(0);
    const rows = page.locator("#network .network-rows");
    await page.getByRole("button", { name: "Message log" }).click();
    await page.getByLabel("Filter messages").fill("src:14 pgn:61184");
    const command = rows.locator("tr.group-start").first();
    await expect(command).toContainText("From TCP client");
    await expect(command).toContainText("To 75");
    await page.getByRole("button", { name: "Latest values" }).click();
    await page.getByLabel("Filter messages").fill("");
    await page.getByLabel("Source filter").selectOption("75");
    await expect(rows).toContainText("Victron Energy");
    await expect(rows).toContainText("Register Id");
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
    await page.goto(`http://127.0.0.1:${server.httpPort}/#library`);
    for (const model of ["SmartSolar MPPT 100/30", "Orion XS", "Smart IP43"]) {
      await page.getByRole("button", { name: new RegExp(`^Add Victron Energy ${model}`) }).click();
      await expect(page.locator("#feedback")).toContainText("Added");
    }
    await expect(page.locator("#total")).toHaveText("13");
    await page.getByRole("navigation").getByText("Simulator").click();
    const row = (model: string) => page.getByRole("listitem").filter({ hasText: model });
    await expect(row("SmartSolar MPPT 100/30")).toContainText("Instances 2–3");
    await expect(row("Orion XS")).toContainText("Instances 4–5");
    await expect(row("Smart IP43")).toContainText("Instances 6–8");
    const edit = async (model: string) => {
      await row(model).getByRole("link").click();
      await page.locator("#instrument").getByRole("button", { name: /^Edit/ }).click();
    };
    const save = async () => {
      await page.locator("#save").click();
      await expect(page.getByRole("dialog")).not.toBeVisible();
      await page.goBack();
    };
    await edit("Orion XS");
    await expect(page.getByLabel("First instance")).toHaveValue("4");
    await page.getByLabel("First instance").fill("3");
    await page.locator("#save").click();
    await expect(page.locator("#problem")).toContainText("unique");
    await page.getByLabel("First instance").fill("4");
    await save();
    await edit("Smart IP43");
    await expect(page.getByLabel("First instance")).toHaveAttribute("max", "250");
    await page.getByLabel("Bank 1 (A)").fill("30");
    await page.locator("#save").click();
    await expect(page.locator("#problem")).toContainText("30 A");
    await page.getByLabel("Bank 1 (A)").fill("24");
    await save();
    await edit("SmartSolar MPPT 100/30");
    await page.getByLabel("PV input (V)").fill("38.25");
    await page.locator("#save").click();
    await expect(page.getByRole("dialog")).not.toBeVisible();
    await page.reload();
    const solar = page.locator("#instrument");
    await expect(solar).toContainText("Instances 2–3");
    const pv = solar.getByRole("region", { name: "PGN 127508 Battery Status" }).nth(1);
    await expect(pv).toContainText("Instance 3");
    await near(pv.locator("dd").first(), [[38.25, 0.041]]);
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
    await page.getByRole("link", { name: "DST XXX, source 65", exact: true }).click();
    const depth = page.locator('dd[data-src="65"][data-field="depth"]');
    await expect(depth).toBeVisible();
    await expect(depth).toHaveText(/^\d/);
    const firstDepth = await depth.innerText();
    await expect(depth).not.toHaveText(firstDepth, { timeout: 8000 });
    await page.getByRole("button", { name: "Edit DST XXX, source 65" }).click();
    await expect(page.getByLabel("Water depth (m)")).toHaveValue("4.8");
    await page.locator("#cancel").click();
    expect((await state()).config).toEqual(initial.config);
    await page.getByRole("link", { name: "Instruments", exact: true }).click();
    await page.getByRole("link", { name: "SmartShunt 500A, source 21", exact: true }).click();
    await page.getByRole("button", { name: "Edit SmartShunt 500A, source 21" }).click();
    await page.getByLabel("Voltage (V)").fill("11.8");
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByRole("dialog")).not.toBeVisible();
    const volts = () => [...traffic.matchAll(/R 19F21415 00 ([0-9A-F]{2}) ([0-9A-F]{2})/g)]
      .map(([, low, high]) => parseInt(high! + low!, 16) / 100);
    await expect.poll(() => volts().some(v => Math.abs(v - 11.8) <= 0.041)).toBe(true);
    expect(await page.evaluate(async body => (await fetch("/api/state", {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    })).status, initial)).toBe(409);
    // The power switch works from the list without opening the instrument.
    await page.goBack();
    await page.getByRole("switch", { name: /source 21$/ }).click();
    await expect(page.getByRole("switch", { name: /source 21$/ })).not.toBeChecked();
    await expect(page).toHaveURL(/#simulator$/);
    await page.getByRole("link", { name: "SmartShunt 500A, source 21", exact: true }).click();
    await expect(page.getByRole("switch", { name: /source 21$/ })).not.toBeChecked();
    await page.getByRole("button", { name: /Duplicate .*source 21$/ }).click();
    await page.getByRole("button", { name: "Duplicate device", exact: true }).click();
    await expect(page.locator("#total")).toHaveText("11");
    await expect(page).toHaveURL(/#device\/23$/);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole("button", { name: /Remove .*source 23$/ }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.locator("#total")).toHaveText("10");
    await expect(page).toHaveURL(/#simulator$/);
    await page.getByRole("link", { name: "Add from Library" }).click();
    await page.getByRole("button", { name: "Add Airmar DST810 to boat" }).click();
    await expect(page.locator("#total")).toHaveText("11");
    await page.getByRole("link", { name: "Configure DST XXX, source 71" }).click();
    await expect(page.getByRole("switch", { name: "Power DST XXX, source 71" })).toBeChecked();
    await page.getByRole("button", { name: "Edit DST XXX, source 71" }).click();
    await page.getByLabel("Water depth (m)").fill("12.34");
    await page.getByLabel("Water temperature (°C)").fill("18.5");
    await page.getByLabel("Speed through water (kn)").fill("5.6");
    await page.locator("#save").click();
    await expect(page.getByRole("dialog")).not.toBeVisible();
    await page.goto("about:blank");
    await server.close();
    server = await startSimulator(settings);
    await page.goto(url());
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

test("a multi-node device claims a block of addresses, and a switch bank takes the next free instance", async ({ page }) => {
  const directory = await mkdtemp(join(tmpdir(), "lab-nodes-"));
  const server = await startSimulator({ directory, host: "127.0.0.1", httpPort: 0, tcpPort: 0 });
  const url = `http://127.0.0.1:${server.httpPort}`;
  const add = async (name: string) => {
    await page.goto(`${url}/#library`);
    await page.getByRole("button", { name: `Add ${name} to boat` }).click();
    await expect(page.locator("#feedback")).toContainText("Added");
  };
  try {
    await add("CZone COI");
    await add("CZone COI");
    await add("Simrad NSX 3012UW");
    await add("Simrad NSX 3012UW");
    const { config } = await (await fetch(`${url}/api/state`)).json();
    const [, ...added] = config.devices.slice(-4);
    expect(added.map((d: { instance: number }) => d.instance)).toEqual([2, 0, 1]);
    expect(added[2].src - added[1].src).toBe(4);
    expect(added[2].uniqueNumber - added[1].uniqueNumber).toBeGreaterThanOrEqual(4);

    const first = added[1].src;
    await page.goto(`${url}/#device/${first}`);
    const card = page.locator("#instrument");
    await expect(card).toContainText(`SRC ${first}–${first + 3}`);
    await expect(card).toContainText(`${first + 1}: NSX-12UW iGPS`);
    const position = card.getByRole("region", { name: `PGN 129025 Position, Rapid Update from source ${first + 1}` });
    await expect(position).toContainText("Every 100 ms");
    await expect(card.locator("#instrument-traffic-summary, .pgn-groups").first()).toBeVisible();
    await expect(page.locator("#instrument-traffic-summary")).toContainText(`sent by sources ${first}–${first + 3}`);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    await page.getByRole("button", { name: /^Edit NSX-12UW/ }).click();
    await page.getByLabel("Depth below transducer (m)").fill("33.3");
    await page.getByLabel("Slow down (1000 = observed rates)").fill("2000");
    await page.locator("#save").click();
    await expect(page.getByRole("dialog")).not.toBeVisible();
    await expect(position).toContainText("Every 200 ms");

    await page.goto(`${url}/#device/${added[0].src}`);
    await page.getByRole("button", { name: /^Edit C1/ }).click();
    await expect(page.getByRole("combobox", { name: "Channel 13", exact: true })).toHaveValue("3");
    await page.getByRole("combobox", { name: "Channel 17", exact: true }).selectOption("1");
    await page.getByRole("textbox", { name: "Channel 17 label" }).fill("Deck wash");
    await page.locator("#save").click();
    await expect(page.getByRole("dialog")).not.toBeVisible();
    await expect(card.locator(".channels div").filter({ hasText: "Channel 17" })).toContainText("Deck wash");
    await expect(card.locator(".channels div").filter({ hasText: "Channel 13" }).locator("dd")).toHaveText("N/A");
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("with CZone emulation, a circuit's output reads off rather than unavailable and one 65284 is listed", async ({ page }) => {
  const directory = await mkdtemp(join(tmpdir(), "lab-czone-"));
  const server = await startSimulator({ directory, host: "127.0.0.1", httpPort: 0, tcpPort: 0, czone: { mode: "standard", log: () => {} } });
  try {
    await page.goto(`http://127.0.0.1:${server.httpPort}/#device/43`);
    const card = page.locator("#instrument");
    const output = (n: number) => card.locator(".channels div").filter({ hasText: `Channel ${n}` }).first().locator("dd");
    await expect(output(13)).toHaveText("Off");
    await expect(output(15)).toHaveText("N/A");
    await expect(card.getByRole("region", { name: /^PGN 65284/ })).toHaveCount(1);
    await expect(card.getByRole("region", { name: "PGN 65284 CZone Switch Status" })).toContainText("Every 1000 ms");
    await expect(card.getByRole("region", { name: "PGN 127508 Battery Status" }).locator("dl")).toHaveAttribute("aria-label", "Live readings");
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
