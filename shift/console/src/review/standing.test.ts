import type { JobDetail } from "@lictory/shift-contracts/api";
import { expect, test } from "vitest";
import { standingOf, statusOf } from "./standing.ts";

type Over = Omit<Partial<JobDetail>, "change"> & { change?: Partial<JobDetail["change"]> };
const job = ({ change, ...over }: Over = {}) =>
  ({
    id: "job_1",
    name: "PAY-1",
    state: "completed",
    wait: null,
    reason: null,
    error: null,
    authority: "shift",
    source: { kind: "person", url: null, label: null },
    baseBranch: "main",
    group: null,
    peers: [],
    openRequests: 0,
    steps: ["followUp"],
    attempts: [{ publication: "updated" }],
    ...over,
    change: {
      state: "open",
      headSha: "a".repeat(40),
      number: 1,
      checks: "passed",
      review: "approved",
      blockers: [],
      decisions: [],
      problem: null,
      mergedSha: null,
      ...change,
    },
  }) as unknown as JobDetail;
const at = (over: Over, facts = { hosted: true, mayMerge: true }) => {
  const { action, second } = standingOf(job(over), facts);
  return [statusOf(job(over)).label, action, second];
};

test("one status and one action for every place a job can stand in", () => {
  const wait = { on: "slot", text: "Waiting." } as const;
  expect(at({ state: "queued", wait, change: { state: "none" } })).toEqual(["Queued", null, null]);
  expect(at({ state: "held", steps: ["resume"], change: { state: "none" } })).toEqual([
    "On hold",
    "resume",
    null,
  ]);
  expect(at({ state: "waiting", openRequests: 1 })).toEqual(["Needs an answer", "answer", null]);
  const lictory = {
    authority: "lictory",
    source: { kind: "lictory", url: "https://lictory.example.test", label: null },
  } as const;
  expect(at({ state: "waiting", openRequests: 1, ...lictory })[1]).toBe("source");
  expect(at({ state: "waiting", wait, steps: [], ...lictory })[1]).toBe("source");
  expect(at({ state: "waiting", wait, steps: ["finish"] })).toEqual(["Waiting", "finish", null]);
  expect(at({ state: "failed", error: "No.", steps: ["retry", "publish"] })).toEqual([
    "Failed",
    "retry",
    "publish",
  ]);
  expect(at({ state: "canceled", steps: [] })).toEqual(["Canceled", null, null]);
  expect(at({ change: { state: "none" } })).toEqual(["Finished", null, null]);
  expect(at({ change: { state: "pushed" } }, { hosted: false, mayMerge: true })).toEqual([
    "Branch pushed",
    "review",
    "take",
  ]);
  expect(at({ steps: ["followUp", "publish"], change: { problem: "Refused." } })).toEqual([
    "Merge issue",
    "publish",
    "sendBack",
  ]);
  expect(at({ change: { checks: "failed", blockers: ["Failed: test."] } })).toEqual([
    "Checks failed",
    "sendBack",
    null,
  ]);
  expect(at({ change: { review: "changes_requested", blockers: ["x"] } })).toEqual([
    "Changes requested",
    "sendBack",
    null,
  ]);
  expect(at({ change: { checks: "pending", blockers: ["x"] } })).toEqual([
    "Checks pending",
    "review",
    null,
  ]);
  expect(at({ change: { review: "none", blockers: ["x"], decisions: ["approve"] } })).toEqual([
    "Needs review",
    "approve",
    null,
  ]);
  expect(at({ change: { decisions: ["withdraw-approval", "merge"] } })).toEqual([
    "Ready to merge",
    "merge",
    null,
  ]);
  expect(at({ change: { state: "merging" } })).toEqual(["Merging", null, null]);
  expect(at({ change: { state: "merged" } })).toEqual(["Merged", null, null]);
  expect(
    at({ authority: "lictory", source: { kind: "lictory", url: "https://l.test", label: null } }),
  ).toEqual(["Ready to merge", "source", null]);
});

test("a run that changed nothing never looks like a new version", () => {
  const { text } = standingOf(
    job({
      attempts: [{ publication: "updated" }, { publication: "unchanged" }] as never,
      change: { decisions: ["merge"] },
    }),
    { hosted: true, mayMerge: true },
  );
  expect(text).toContain("aaaaaaa");
  expect(text.match(/aaaaaaa/g)).toHaveLength(2);
});

test("a group stands to be compared until one is kept", () => {
  const peer = (name: string, state: string, choice: string | null = null) => ({
    name,
    state,
    choice,
  });
  const group = { id: "grp", choice: null };
  const peers = [peer("PAY-1", "completed"), peer("PAY-2", "running")] as never;
  expect(at({ group, peers, steps: ["keep"] })).toEqual(["To compare", "keep", null]);
  const dropped = {
    group: { id: "grp", choice: "dropped" as const },
    peers: [peer("PAY-2", "completed", "kept")] as never,
  };
  expect(at({ ...dropped, steps: [] })).toEqual(["Not kept", null, null]);
  expect(standingOf(job(dropped), { hosted: true, mayMerge: true }).text).toContain("PAY-2");
});
