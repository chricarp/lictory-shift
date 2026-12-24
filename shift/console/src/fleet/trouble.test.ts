import { expect, test } from "vitest";
import type { Node } from "./fleet.tsx";
import { troubles } from "./trouble.ts";

const healthy = {
  online: true,
  refusing: false,
  reach: "private",
  state: "active",
  running: 0,
  lastError: null,
  lastSeenAt: new Date(0).toISOString(),
  machine: { version: "2", updates: true, codingTools: [{ id: "claude" }] },
  agents: [{ id: "claude", version: "1.0.0", state: "current" }],
} as unknown as Node;
const fixes = (over: object, release: string | null = "2") =>
  troubles({ ...healthy, ...over } as Node, release).map((t) => t.fix);

test("a machine that works has no trouble, also while it waits for its update", () => {
  expect(fixes({})).toEqual([]);
  expect(fixes({}, "3")).toEqual([]);
  expect(fixes({ refusing: true, machine: { ...healthy.machine, updating: "3" } }, "3")).toEqual(
    [],
  );
});

test("a machine that was taken out of service may be off", () => {
  expect(fixes({ online: false, state: "draining" })).toEqual([]);
});

test("a version that failed is trouble, and an agent that only moves is none", () => {
  const its = (state: string) => ({
    agents: [{ id: "claude", version: "1.0.0", state, next: "1.1.0" }],
  });
  expect(fixes(its("failed"))).toEqual([null]);
  expect(fixes(its("installing"))).toEqual([]);
  expect(fixes(its("none"))).toEqual([null]);
});

test("every cause is said once, with its own remedy", () => {
  const lastError = { message: "The disk is full.", at: healthy.lastSeenAt };
  expect(fixes({ online: false, lastError })).toEqual(["restart"]);
  expect(fixes({ refusing: true, lastError })).toEqual([null]);
  expect(fixes({ machine: { ...healthy.machine, updateFailed: "3" } }, "3")).toEqual(["update"]);
});
