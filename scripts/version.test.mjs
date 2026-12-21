import { expect, it, vi } from "vitest";
import { build, isNewer, releaseChecker } from "../apps/simulator/src/version.ts";

it("compares numeric release components, not strings", () => {
  expect(build.library).toMatch(/^[a-f0-9]{40}$/);
  expect(isNewer("0.10.0", "0.9.9")).toBe(true);
  expect(isNewer("1.0.0", "1.0.0")).toBe(false);
  expect(isNewer("0.10.1", "1.0.0")).toBe(false);
});

it("only checks on demand and coalesces checks for one hour", async () => {
  vi.useFakeTimers();
  try {
    const request = vi.fn(async () => Response.json({ tag_name: "v1.2.3" }));
    const check = releaseChecker(request);
    expect(request).not.toHaveBeenCalled();
    expect(await Promise.all([check(), check()])).toEqual(["1.2.3", "1.2.3"]);
    await check();
    expect(request).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(3600000);
    await check();
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("distinguishes a missing release from an offline or invalid response", async () => {
  expect(await releaseChecker(async () => new Response(null, { status: 404 }))()).toBeNull();
  await expect(releaseChecker(async () => Response.json({ tag_name: "edge" }))()).rejects.toThrow();
  await expect(releaseChecker(async () => { throw new Error("offline"); })()).rejects.toThrow("offline");
});
