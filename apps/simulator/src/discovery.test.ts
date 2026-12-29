import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { advertise, labId, lanAddress } from "./discovery.js";

// No real mDNS sockets or LAN binds, including on a developer's laptop.
const mdns = vi.hoisted(() => ({
  shutdown: vi.fn(async () => {}),
  createService: vi.fn(() => ({
    advertise: vi.fn(async () => {}),
    getFQDN: () => "Lab._ydwg-raw._tcp.local.",
    getHostname: () => "lab.local.",
  })),
}));
vi.mock("@homebridge/ciao", () => ({ getResponder: vi.fn(() => mdns) }));
vi.mock("node:os", async importOriginal => ({
  ...await importOriginal<typeof import("node:os")>(),
  networkInterfaces: () => ({
    lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    wifi: [
      { address: "192.0.2.42", family: "IPv4", internal: false },
      { address: "192.0.2.43", family: "IPv4", internal: false },
    ],
  }),
}));

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "lab-discovery-"));
  vi.clearAllMocks();
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

it("persists one UUID per installation, never silently replacing a corrupt ID", () => {
  const id = labId(directory);
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  expect(labId(directory)).toBe(id);
  const other = mkdtempSync(join(directory, "other-"));
  expect(labId(other)).not.toBe(id);
  writeFileSync(join(directory, "lab-id.txt"), "not an ID");
  expect(() => labId(directory)).toThrow(/UUID/);
});

it("only accepts a local non-loopback IPv4 interface", () => {
  expect(lanAddress("192.0.2.42")).toBe("192.0.2.42");
  for (const host of [undefined, "", "0.0.0.0", "::", "127.0.0.1", "192.0.2.43", "192.0.2.99", "nmea-simulator"]) {
    expect(() => lanAddress(host)).toThrow(/SIM_RAW_HOST/);
  }
  expect(existsSync(join(directory, "lab-id.txt"))).toBe(false);
});

it("publishes simulated RAW at the listener port and uses a stable host across renames", async () => {
  const id = labId(directory);
  const host = "192.0.2.42";
  const record = {
    name: "Marine Equipment Simulator", type: "ydwg-raw", domain: "local", port: 3223,
    hostname: `equip-sim-${id.replaceAll("-", "").slice(0, 12)}`, restrictedAddresses: [host],
    txt: { v: "1", id, source: "simulated" },
  };
  await advertise(host, 3223, id)();
  expect(mdns.createService).toHaveBeenCalledWith(record);
  expect(mdns.createService.mock.results[0]!.value.advertise).toHaveBeenCalledOnce();
  expect(mdns.shutdown).toHaveBeenCalledOnce();
  await advertise(host, 3223, id, "Dock lab")();
  expect(mdns.createService).toHaveBeenLastCalledWith({ ...record, name: "Dock lab" });
  expect(() => advertise(host, 3223, id, "é".repeat(32))).toThrow(/SIM_BONJOUR_NAME/);
});
