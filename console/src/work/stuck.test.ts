import type { JobView } from "@lictory/shift-contracts/api";
import { expect, test } from "vitest";
import { byCause } from "./stuck.ts";

const job = (id: string, wait: JobView["wait"]) => ({ id, wait }) as JobView;

test("one cause that holds many jobs is one group, and what waits only for room is the queue", () => {
  const provider = { on: "provider", text: "Down", connectionId: "a" } as const;
  const { queued, stuck } = byCause([
    job("1", { on: "slot", text: "Busy" }),
    job("2", { on: "held", text: "By Olivia" }),
    job("3", provider),
    job("4", { ...provider, connectionId: "b" }),
    job("5", { ...provider, since: "2026-01-01T00:00:00Z" }),
    job("6", null),
    job("7", { on: "project_limit", text: "2 of 2" }),
  ]);
  expect(queued.map((j) => j.id)).toEqual(["1", "6", "7"]);
  expect(stuck.map((g) => g.jobs.map((j) => j.id))).toEqual([["3", "5"], ["2"], ["4"]]);
});

test("repositories without a connection retry independently", () => {
  const wait = { on: "host", text: "Away" } as const;
  const { stuck } = byCause(
    ["a", "a", "b"].map((projectId, i) => ({ ...job(String(i), wait), projectId })),
  );
  expect(stuck.map((g) => g.jobs.length)).toEqual([2, 1]);
});
