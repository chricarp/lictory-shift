import type { Wait } from "@lictory/shift-contracts";
import { expect, test } from "vitest";
import { givesBack } from "./waits.ts";

const now = new Date("2026-12-22T12:00:00Z");
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
const at = (minutes: number) => ago(-minutes).toISOString();
type Row = Parameters<typeof givesBack>[0];
const queued = (over: Partial<Row> = {}): Row => ({
  state: "queued",
  generation: 1,
  wait: null,
  reason: null,
  notBefore: null,
  stateSince: ago(600),
  ...over,
});
const waits = (on: Wait["on"], until?: string) => ({
  problem: null,
  wait: { on, text: "why", ...(until && { until }) },
});
const free = { problem: null, wait: null };
const back = (row: Row, eligibility: Parameters<typeof givesBack>[1], since: Date | null = null) =>
  givesBack(row, eligibility, since, now).back;

test("work that has begun waits out what passes by itself, however long it takes", () => {
  for (const on of ["provider", "rate_limit", "host", "slot", "project_limit"] as const)
    expect(back(queued(), waits(on)), on).toBeNull();
  const own = { on: "provider" as const, text: "why", until: at(5) };
  expect(back(queued({ notBefore: ago(-5), wait: own }), free)).toBeNull();
  expect(back(queued(), waits("budget", at(40)))).toBeNull();
});

test("a wait without an end in sight goes back with its reason", () => {
  expect(back(queued(), waits("paused"))).toEqual({ text: "why", until: null });
  expect(back(queued(), waits("budget", at(600)))).toEqual({ text: "why", until: at(600) });
  expect(back(queued(), { problem: "The agent was removed.", wait: null })).toEqual({
    text: "The agent was removed.",
    until: null,
  });
  const held = queued({ state: "held", reason: "Everything is stopped." });
  expect(back(held, free)?.text).toBe("Everything is stopped.");
});

test("a dead pool gets five minutes, counted from when it died and not from an outage before", () => {
  for (const eligibility of [waits("machine"), free]) {
    const first = givesBack(queued(), eligibility, null, now);
    expect(first).toEqual({ back: null, stuckSince: now });
    expect(back(queued(), eligibility, ago(4))).toBeNull();
    expect(back(queued(), eligibility, ago(6))).not.toBeNull();
  }
  expect(givesBack(queued(), waits("provider"), ago(4), now).stuckSince).toBeNull();
});

test("a job that has not begun goes back soon, so another runner can have it", () => {
  expect(back(queued({ generation: 0, stateSince: now }), waits("slot"))).toBeNull();
  expect(back(queued({ generation: 0, stateSince: ago(1) }), waits("slot"))?.text).toBe("why");
});

test("a job with an agent, or one that ended, is never given back", () => {
  for (const state of ["assigned", "running", "waiting", "completed", "canceled"] as const)
    expect(back(queued({ state }), waits("paused"), ago(6))).toBeNull();
});
