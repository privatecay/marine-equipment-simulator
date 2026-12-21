// Linux Docker: multicast runs on the NAS, not the simulator's private bridge.
import { setTimeout as delay } from "node:timers/promises";
import { advertise, lanAddress } from "./discovery.js";

const host = lanAddress(process.env.SIM_RAW_HOST);
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => stop.abort());

async function runningLab() {
  try {
    const response = await fetch(`http://${process.env.SIM_HTTP_BIND}/health`, {
      signal: AbortSignal.timeout(2000), redirect: "error",
    });
    if (response.ok) {
      const { ok, labId } = await response.json() as { ok?: unknown; labId?: unknown };
      if (ok === true && typeof labId === "string") return labId;
    }
  } catch {
    // Includes normal downtime during a restart or upgrade.
  }
}

let current: string | undefined;
let withdraw: (() => Promise<void>) | undefined;
while (!stop.signal.aborted) {
  const id = await runningLab();
  if (stop.signal.aborted) break;
  if (id !== current) {
    await withdraw?.();
    current = id;
    withdraw = id ? advertise(host, 2223, id, process.env.SIM_BONJOUR_NAME) : undefined;
  }
  await delay(5000, undefined, { signal: stop.signal }).catch(() => {});
}
await withdraw?.();
