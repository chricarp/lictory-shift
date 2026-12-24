import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import { Lease } from "./lease.ts";

test("without an answer an attempt stands still, counted from when it was asked for", async () => {
  const lease = new Lease(performance.now() - 200, 260);
  expect(lease.held).toBe(true);
  await sleep(90);
  expect(lease.held).toBe(false);
  expect(lease.signal.aborted).toBe(false);
  const waiting = lease.back();
  lease.renew(performance.now(), 500);
  await waiting;
  expect(lease.held).toBe(true);
  lease.close();
});

test("a late answer to an old request does not shorten it", async () => {
  const lease = new Lease(performance.now(), 300);
  lease.renew(performance.now() - 5000, 5050);
  await sleep(90);
  expect(lease.held).toBe(true);
  lease.close();
});

test("a delayed timer does not hide that time is up", () => {
  const lease = new Lease(performance.now(), 20);
  // Blocks this thread, as a stopped or overloaded machine does.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
  expect(lease.holding.aborted).toBe(true);
  lease.close();
});

test("a claim already past its lease waits for the hub", () => {
  const lease = new Lease(performance.now() - 100, 50);
  expect(lease.held).toBe(false);
});

test("what is lost stays lost, and nobody waits for it any more", async () => {
  const lease = new Lease(performance.now() - 100, 50);
  const waiting = lease.back();
  lease.lose("Someone else has it.");
  await expect(waiting).rejects.toThrow("Someone else has it.");
  lease.renew(performance.now(), 1000);
  expect(lease.held).toBe(false);
  expect(lease.signal.aborted).toBe(true);
});
