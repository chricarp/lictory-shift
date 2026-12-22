import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import { Lease, LeaseLost } from "./lease.ts";

test("a lease ends by itself, counted from when it was asked for", async () => {
  const lease = new Lease(performance.now() - 900, 1000);
  expect(lease.signal.aborted).toBe(false);
  await sleep(150);
  expect(lease.signal.reason).toBeInstanceOf(LeaseLost);
  // Nothing brings it back: the job may run elsewhere already.
  lease.renew(performance.now(), 60_000);
  expect(lease.signal.aborted).toBe(true);
});

test("a late answer to an old request does not shorten it", async () => {
  const now = performance.now();
  const lease = new Lease(now, 50);
  lease.renew(now, 5000);
  lease.renew(now - 4900, 5000);
  await sleep(150);
  expect(lease.signal.aborted).toBe(false);
  lease.close();
});

test("a delayed timer cannot let a heartbeat revive an expired lease", () => {
  const lease = new Lease(performance.now(), 10);
  // A suspended process runs no timers.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
  lease.renew(performance.now(), 1000);
  expect(lease.signal.reason).toBeInstanceOf(LeaseLost);
});

test("a claim already past its lease starts fenced", () => {
  const lease = new Lease(performance.now() - 2000, 1000);
  expect(lease.signal.reason).toBeInstanceOf(LeaseLost);
});
