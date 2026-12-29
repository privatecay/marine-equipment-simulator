import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { getResponder } from "@homebridge/ciao";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function labId(directory: string) {
  const path = join(directory, "lab-id.txt");
  if (!existsSync(path)) writeFileSync(path, `${randomUUID()}\n`, { flag: "wx", mode: 0o600, flush: true });
  const id = readFileSync(path, "utf8").trim();
  if (!uuid.test(id)) throw new Error(`Invalid lab UUID in ${path}`);
  return id;
}

// Never let a missing or wildcard address make mDNS fall back to every interface.
export function lanAddress(host: string | undefined) {
  // The responder uses the first IPv4 record on an interface, not an alias.
  if (!host || !isIPv4(host) || !Object.values(networkInterfaces()).some(
    records => records?.find(record => record.family === "IPv4" && !record.internal)?.address === host,
  )) throw new Error("Set SIM_RAW_HOST to the primary IPv4 address on the trusted LAN interface");
  return host;
}

export function advertise(host: string, port: number, id: string, name = "Marine Equipment Simulator") {
  lanAddress(host);
  if (!uuid.test(id)) throw new Error("Invalid lab UUID");
  if (!name.trim() || Buffer.byteLength(name) > 63 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new Error("Use 1–63 UTF-8 bytes for SIM_BONJOUR_NAME");
  }
  const responder = getResponder({ interface: host, disableIpv6: true });
  const service = responder.createService({
    name, type: "ydwg-raw", domain: "local", port, // DNS-SD defaults to TCP.
    hostname: `equip-sim-${id.replaceAll("-", "").slice(0, 12)}`, restrictedAddresses: [host],
    txt: { v: "1", id, source: "simulated" },
  });
  void service.advertise().then(() => {
    console.log(`Bonjour: ${service.getFQDN()} → ${service.getHostname()} port ${port} (${host})`);
  }).catch(error => console.error("Bonjour advertisement failed", error));
  return () => responder.shutdown();
}
