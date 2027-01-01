import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { startCatalog } from "../apps/simulator/dist/catalog-sync.js";
import { bundledFeed, parseCatalog } from "../apps/simulator/dist/library.js";
import { startSimulator } from "../apps/simulator/dist/server.js";

const revision = "b".repeat(40);
const fixture = () => {
  const feed = structuredClone(bundledFeed());
  feed.revision = revision;
  return feed;
};

test("refresh adds a catalog-only device, persists its illustration offline and leaves boats alone", async ({ page }) => {
  const directory = await mkdtemp(join(tmpdir(), "lab-library-"));
  const feed = fixture();
  const wind = feed.devices.find(d => d.profile === "wind")!;
  feed.devices.push({ ...wind, profile: "new-sensor", model: "Future WX", description: "New wind instrument" });
  let attempts = 0;
  const settings = { directory, host: "127.0.0.1", httpPort: 0, tcpPort: 0 };
  let server = await startSimulator({ ...settings, catalogFetch: async () => {
    if (++attempts === 1) throw new Error("offline at startup");
    return Response.json(feed);
  } });
  const url = () => `http://127.0.0.1:${server.httpPort}`;
  try {
    const boats = await readFile(join(directory, "devices.json"), "utf8");
    await page.goto(`${url()}/#library`);
    await expect(page.locator("#catalog-status")).toContainText("Refresh failed");
    await page.getByLabel("Manufacturer", { exact: true }).selectOption("Airmar");
    const sensor = page.locator(".product").filter({ hasText: "Future WX" });
    await expect(sensor).toHaveCount(0);
    expect((await fetch(`${url()}/api/library/refresh`, { method: "POST" })).status).toBe(403);
    expect(attempts).toBe(1);
    await page.getByRole("button", { name: "Refresh library" }).click();
    await expect(sensor).toContainText("Catalog only");
    await expect(sensor.locator(".install")).toHaveCount(0);
    await expect(page.locator("#make")).toHaveValue("Airmar");
    await expect(page.locator("#catalog-status")).toContainText(revision.slice(0, 7));
    expect(attempts).toBe(2);
    await page.goto("about:blank");
    await server.close();
    server = await startSimulator({ ...settings, catalogFetch: async () => { throw new Error("offline"); } });
    await page.goto(`${url()}/#library`);
    await expect(page.locator("#catalog-status")).toContainText("Cached");
    await expect(sensor).toBeVisible();
    await sensor.locator("img").evaluate((img: HTMLImageElement) => img.decode());
    expect(await readFile(join(directory, "devices.json"), "utf8")).toBe(boats);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("startup and manual checks share downloads and invalid updates never replace the cache", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lab-sync-"));
  const cache = join(directory, "lab-catalog.json");
  await writeFile(cache, "broken");
  const feed = fixture();
  const calls: RequestInit[] = [];
  const responses = [
    Response.json(feed, { headers: { etag: '"catalog"' } }),
    new Response(null, { status: 304 }),
    Response.json({ ...feed, version: 2 }),
    Response.json({ ...feed, devices: [] }),
    new Response(new Uint8Array(8 * 1024 * 1024 + 1)),
    new Response("offline", { status: 503 }),
  ];
  const catalog = startCatalog(directory, async (_, options) => {
    calls.push(options!);
    return responses.shift()!;
  });
  try {
    expect(catalog.status.source).toBe("bundled");
    expect(await Promise.all([catalog.refresh(), catalog.refresh()])).toEqual([true, true]);
    expect(calls).toHaveLength(1);
    expect(catalog.status.revision).toBe(revision);
    const saved = await readFile(cache, "utf8");
    expect(await catalog.refresh()).toBe(true);
    expect(calls[1].headers).toEqual({ "If-None-Match": '"catalog"' });
    while (responses.length) {
      expect(await catalog.refresh()).toBe(false);
      expect(catalog.status.revision).toBe(revision);
      expect(await readFile(cache, "utf8")).toBe(saved);
    }
  } finally {
    await catalog.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("incompatible senders stay catalog-only and unsafe or duplicate records are rejected", () => {
  const feed = fixture();
  const device = feed.devices.find(d => d.profile === "wind")!;
  const available = () => parseCatalog(feed).library.manufacturers.Airmar["220WX"].simulatable;
  expect(available()).toBe(true);
  device.simulatedPGNs.push(127508);
  expect(available()).toBe(false);
  device.simulatedPGNs.pop();
  device.simulation!.fields.wind.max++;
  expect(available()).toBe(false);
  feed.devices.push(device);
  expect(() => parseCatalog(feed)).toThrow();
  feed.devices.pop();
  device.artwork.front.data = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>').toString("base64");
  expect(() => parseCatalog(feed)).toThrow();
});

test("a build with newer simulations than the last download can use its bundled library", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lab-bundled-"));
  const older = fixture();
  older.devices = older.devices.filter(d => d.profile !== "simrad-nac-2");
  await writeFile(join(directory, "lab-catalog.json"), JSON.stringify(older));
  const listed = (catalog: ReturnType<typeof startCatalog>) => catalog.current.library.manufacturers.Simrad!["NAC-2"];
  const cached = startCatalog(directory);
  const bundled = startCatalog(directory, undefined, false);
  try {
    expect(cached.status.source).toBe("cached");
    expect(listed(cached)).toBeUndefined();
    expect(bundled.status).toMatchObject({ source: "bundled", enabled: false });
    expect(listed(bundled)!.simulatable).toBe(true);
  } finally {
    await Promise.all([cached.close(), bundled.close()]);
    await rm(directory, { recursive: true, force: true });
  }
});
