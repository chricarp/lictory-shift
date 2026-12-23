import { projectPolicy, type BranchRun } from "@lictory/shift-contracts";
import { and, asc, eq, sql } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { auditEntry, change, job, project } from "../db/schema.ts";
import { drainOutbox } from "../worker/outbox.ts";
import { hostEffects, pollHosts } from "../hosts/effects.ts";
import { openCi, type CiJob } from "../test/ci.ts";
import { addNode, addOrganization, openWorld } from "../test/world.ts";
import { attention } from "./attention.ts";
import { saveConnection } from "./connections.ts";
import type { Hub } from "./core.ts";
import { pollIssues } from "./intake.ts";
import { claim, finished, started } from "./leases.ts";
import { updateProject } from "./projects.ts";
import { branchRuns, repairLast, verdictOf } from "./repairs.ts";

const { hub } = await openWorld();
const kinds = ["github", "gitlab"] as const;
const [A, B, C] = ["a", "b", "c"].map((x) => x.repeat(40)) as [string, string, string];
const unit: CiJob = { name: "unit", result: "failed", test: "rounds half up" };
const green: CiJob = { name: "unit", result: "passed" };
const lost = (kind: string): CiJob => ({
  name: "unit",
  result: "failed",
  reason: kind === "github" ? "timed_out" : "runner_system_failure",
});

async function setup(kind: (typeof kinds)[number], on = true, more: object = {}) {
  const ci = await openCi(kind);
  onTestFinished(() => ci.close());
  const { owner, agentId, organizationId: org, project: p, poolId } = await addOrganization(hub);
  const { id: connectionId } = await saveConnection(hub, owner, {
    kind,
    name: "Host",
    config: { baseUrl: ci.baseUrl },
    secret: "synthetic",
  });
  await updateProject(hub, owner, p.id, {
    name: p.name,
    key: p.key,
    defaultAgentId: agentId,
    repository: {
      connectionId,
      fullName: "acme/demo",
      cloneUrl: ci.baseUrl + "/acme/demo.git",
      defaultBranch: "main",
    },
    policy: projectPolicy.parse({ repairDefaultBranch: on, ...more }),
  });
  const poll = (by: Hub = hub) => pollIssues(by, org, p.id);
  const jobs = () =>
    hub.db
      .select()
      .from(job)
      .where(and(eq(job.organizationId, org), eq(job.sourceKind, "pipeline")))
      .orderBy(asc(job.number));
  const row = async () => (await hub.db.select().from(project).where(eq(project.id, p.id)))[0]!;
  const branch = async (): Promise<BranchRun | undefined> => branchRuns(await row())[0];
  const audits = async (action: string) =>
    hub.db
      .select()
      .from(auditEntry)
      .where(and(eq(auditEntry.organizationId, org), eq(auditEntry.action, action)));
  /** Lets time pass since the host was asked for a rerun. */
  const later = (minutes: number) => {
    const at = Date.now() + minutes * 60_000;
    vi.spyOn(Date, "now").mockReturnValue(at);
    onTestFinished(() => void vi.restoreAllMocks());
  };
  const { node } = await addNode(hub, owner, poolId);
  const work = async (summary: string) => {
    const a = (await claim(hub, node))!;
    await started(hub, node, a.attemptId, { leaseToken: a.leaseToken, baseSha: B });
    await finished(hub, node, a.attemptId, {
      leaseToken: a.leaseToken,
      error: null,
      outcome: "completed",
      summary,
      lastSeq: 0,
      usage: null,
      publication: "none",
      pushed: null,
    });
    await hostEffects["job.finished"]!(hub, {
      organizationId: org,
      payload: { jobId: a.job.id },
    } as never);
    return a;
  };
  return {
    ci: ci.state,
    connectionId,
    org,
    owner,
    p,
    poll,
    jobs,
    branch,
    row,
    audits,
    later,
    work,
  };
}

test.each(kinds)(
  "%s: a failure that passes on the rerun is flaky and costs no agent",
  async (kind) => {
    const t = await setup(kind);
    const run = { id: 8, head: A, tries: [[unit]] as never[] };
    t.ci.runs = [run];
    await t.poll();
    expect(t.ci.reruns).toEqual([8]);
    expect(await t.branch()).toMatchObject({
      state: "rerunning",
      failed: ["unit · rounds half up"],
      rerun: { head: A, answer: "sent" },
    });
    await t.poll();
    run.tries[1] = [green] as never;
    await t.poll();
    expect(await t.branch()).toMatchObject({
      state: "flaky",
      flakes: [{ failed: ["unit · rounds half up"] }],
    });
    expect((await t.audits("pipeline.flaky")).map((a) => a.data)).toMatchObject([
      { head: A, failed: ["unit · rounds half up"] },
    ]);
    expect(t.ci.reruns).toEqual([8]);
    expect(await t.jobs()).toEqual([]);
  },
);

test.each(kinds)("%s: red again starts one job with both results", async (kind) => {
  const t = await setup(kind);
  const run = { id: 8, head: A, tries: [[unit]] as never[] };
  t.ci.runs = [run];
  await t.poll();
  run.tries[1] = [unit] as never;
  await Promise.all([t.poll(), t.poll()]);
  await t.poll();
  const [first, ...more] = await t.jobs();
  expect(more).toEqual([]);
  expect(first!.task).toContain("run 8 try 1: expected 42");
  expect(first!.task).toContain("run 8 try 2: expected 42");
  expect(first!.task).toContain("rounds half up");
  expect(await t.branch()).toMatchObject({ state: "repairing", jobId: first!.id });
  // The next commits of the same stretch: no rerun, no second job.
  t.ci.runs.unshift({ id: 9, head: B, tries: [[unit]] });
  await t.poll();
  expect(await t.jobs()).toHaveLength(1);
  expect(t.ci.reruns).toEqual([8]);
});

test.each(kinds)("%s: a rerun by a person counts", async (kind) => {
  const t = await setup(kind);
  t.ci.runs = [{ id: 8, head: A, tries: [[unit], [unit]] }];
  await t.poll();
  expect(t.ci.reruns).toEqual([]);
  expect((await t.jobs())[0]!.task).toContain("failed again");
});

test.each(kinds)("%s: a lost answer never leads to a second rerun", async (kind) => {
  const t = await setup(kind);
  const run = { id: 8, head: A, tries: [[unit]] as never[] };
  t.ci.runs = [run];
  t.ci.onRerun = "lost";
  await expect(t.poll()).rejects.toThrow();
  expect((await t.branch())!.rerun).toMatchObject({ answer: null });
  t.ci.onRerun = "ok";
  await t.poll();
  t.later(5);
  await t.poll();
  run.tries[1] = [unit] as never;
  await t.poll();
  expect(t.ci.reruns).toEqual([8]);
  expect(await t.jobs()).toHaveLength(1);
});

test("a host that was down is asked again, and one that never obeys does not hold the repair up", async () => {
  const t = await setup("github");
  t.ci.runs = [{ id: 8, head: A, tries: [[unit]] }];
  t.ci.onRerun = "down";
  await expect(t.poll()).rejects.toThrow();
  t.ci.onRerun = "ignored";
  await t.poll();
  expect(t.ci.reruns).toEqual([]);
  t.later(2);
  await t.poll();
  expect(t.ci.reruns).toEqual([8]);
  t.later(5);
  await t.poll();
  expect(await t.jobs()).toEqual([]);
  t.later(20);
  await t.poll();
  expect(t.ci.reruns).toEqual([8]);
  expect((await t.jobs())[0]!.task).toContain('"rerun": "none"');
});

test.each(kinds)(
  "%s: without the permission the repair starts at once and says so",
  async (kind) => {
    const t = await setup(kind);
    t.ci.runs = [{ id: 8, head: A, tries: [[unit]] }];
    t.ci.onRerun = "forbidden";
    await t.poll();
    expect((await t.jobs())[0]!.task).toContain("the code host refused it");
    expect(await t.branch()).toMatchObject({ state: "repairing", rerun: { answer: "refused" } });
    expect((await t.audits("pipeline.rerun"))[0]!.outcome).toBe("refused");
  },
);

test.each(kinds)("%s: a failure of the host itself starts no agent", async (kind) => {
  const t = await setup(kind);
  const run = { id: 8, head: A, tries: [[lost(kind)]] as never[] };
  t.ci.runs = [run];
  await t.poll();
  run.tries[1] = [lost(kind)] as never;
  await t.poll();
  expect(await t.branch()).toMatchObject({ state: "outside", reason: lost(kind).reason });
  expect(await t.jobs()).toEqual([]);
  await expect(repairLast(hub, t.owner, t.p.id)).rejects.toMatchObject({ kind: "invalid" });
  expect((await attention(hub, t.owner)).outages).toMatchObject([
    { kind: "branch", id: t.p.id, text: "main: " + lost(kind).reason!.replaceAll("_", " ") },
  ]);
  // One real failure beside it is the code's.
  t.ci.runs.unshift({
    id: 9,
    head: B,
    tries: [[lost(kind), { ...unit, name: "lint" }], [{ ...unit, name: "lint" }]],
  });
  await t.poll();
  expect(await t.jobs()).toHaveLength(1);
  expect((await attention(hub, t.owner)).outages).toEqual([]);
});

test.each(kinds)("%s: a canceled run says nothing about the branch, and is shown", async (kind) => {
  const t = await setup(kind);
  t.ci.runs = [{ id: 8, head: A, tries: [[green]] }];
  await t.poll();
  t.ci.runs.unshift({ id: 9, head: B, tries: ["canceled"] });
  await t.poll();
  expect(await t.branch()).toMatchObject({
    state: "passed",
    canceled: { url: expect.any(String) },
  });
  t.ci.runs.unshift({ id: 10, head: C, tries: ["running"] });
  await t.poll();
  expect((await t.branch())!.canceled).toBeNull();
  expect(t.ci.reruns).toEqual([]);
});

test("a branch whose every commit fails does not wait for reruns for ever", async () => {
  const t = await setup("gitlab");
  t.ci.runs = [{ id: 8, head: A, tries: [[unit]] }];
  await t.poll();
  t.ci.runs.unshift({ id: 9, head: B, tries: [[unit]] });
  await t.poll();
  expect(t.ci.reruns).toEqual([8]);
  expect((await t.jobs())[0]!.task).toContain("the next commit failed too");
});

const DEPLOYS = "jobs:\n  unit: {}\n  ship:\n    needs: unit\n    environment: production\n";
const quiet: { why: string; ci?: object; policy?: object }[] = [
  { why: "its workflow deploys", ci: { workflow: DEPLOYS } },
  { why: "its workflow cannot be read", ci: { workflow: null } },
  { why: "a person started it", ci: { event: "workflow_dispatch" } },
  { why: "the project does not want it", policy: { rerunDefaultBranch: false } },
];
test.each(kinds.flatMap((kind) => quiet.map((q) => ({ kind, ...q }))))(
  "$kind: nothing runs again when $why, and the repair starts",
  async ({ kind, ci, policy }) => {
    const t = await setup(kind, true, policy);
    Object.assign(t.ci, ci);
    t.ci.runs = [{ id: 8, head: A, tries: [[unit]] }];
    await t.poll();
    await t.poll();
    expect(t.ci.reruns).toEqual([]);
    expect((await t.jobs()).map((j) => j.task)).toEqual([expect.stringContaining("not tried")]);
  },
);

test.each(kinds)("%s: a commit that is not the newest is never run again", async (kind) => {
  const t = await setup(kind);
  const newer = { id: 9, head: B, at: new Date().toISOString(), tries: ["running"] as never[] };
  t.ci.runs = [newer, { id: 8, head: A, tries: [[unit]] }];
  await t.poll();
  await t.poll();
  expect(t.ci.reruns).toEqual([]);
  expect(await t.jobs()).toEqual([]);
  // One that hangs is not waited for all day.
  t.later(90);
  await t.poll();
  expect(t.ci.reruns).toEqual([]);
  expect(await t.jobs()).toHaveLength(1);
  newer.tries = [[green]] as never;
  await t.poll();
  expect(await t.jobs()).toMatchObject([{ state: "canceled" }]);
});

test("the same failure gets no second job while the change for it is open", async () => {
  const t = await setup("github");
  t.ci.runs = [{ id: 8, head: A, tries: [[unit], [unit]] }];
  await t.poll();
  const [first] = await t.jobs();
  await hub.db.update(job).set({ state: "completed" }).where(eq(job.id, first!.id));
  const change1 = eq(change.jobId, first!.id);
  await hub.db.update(change).set({ state: "open", headSha: B }).where(change1);
  const flip = async (id: number, failure: CiJob) => {
    t.ci.runs.unshift({ id, head: id.toString(16).padStart(40, "0"), tries: [[green]] });
    await t.poll();
    const head = (id + 1).toString(16).padStart(40, "0");
    t.ci.runs.unshift({ id: id + 1, head, tries: [[failure], [failure]] });
    await t.poll();
  };
  await flip(20, unit);
  expect(await t.jobs()).toHaveLength(1);
  expect(await t.branch()).toMatchObject({ state: "repairing", jobId: first!.id });
  await flip(30, { name: "lint", result: "failed" });
  expect(await t.jobs()).toHaveLength(2);
});

test("a branch that flips all day gets a few agents, then a person hears of it", async () => {
  const t = await setup("github");
  for (let id = 10; id < 30; id += 2) {
    const head = (n: number) => n.toString(16).padStart(40, "0");
    t.ci.runs.unshift({ id, head: head(id), tries: [[unit], [unit]] });
    await t.poll();
    t.ci.runs.unshift({ id: id + 1, head: head(id + 1), tries: [[green]] });
    if (id < 28) await t.poll();
  }
  expect(await t.jobs()).toHaveLength(5);
  t.ci.runs.shift();
  expect(await t.branch()).toMatchObject({ state: "outside", jobId: null });
  expect((await attention(hub, t.owner)).outages).toHaveLength(1);
});

test.each([
  ["calls it flaky", "It is slow at times.\nVerdict: flaky"],
  ["has no result twice", "I looked at it."],
])("a branch that still fails after an agent %s is shown to people", async (_, summary) => {
  const t = await setup("github");
  t.ci.runs = [{ id: 8, head: A, tries: [[unit], [unit]] }];
  await t.poll();
  await t.work(summary);
  if (!verdictOf(summary)) await t.work(summary);
  expect(await t.jobs()).toMatchObject([{ state: "completed" }]);
  expect((await attention(hub, t.owner)).outages).toMatchObject([{ kind: "branch" }]);
  t.ci.runs.unshift({ id: 9, head: B, tries: [[green]] });
  await t.poll();
  expect((await attention(hub, t.owner)).outages).toEqual([]);
});

test("a branch that passed and failed again since the last look has a new incident", async () => {
  const t = await setup("github");
  t.ci.runs = [{ id: 8, head: A, tries: [[unit], [unit]] }];
  await pollHosts(hub, {
    org: t.org,
    connectionId: t.connectionId,
    delivery: "build",
    hint: { head: A },
  });
  await drainOutbox(hub, hostEffects);
  expect(await t.jobs()).toMatchObject([{ state: "queued", baseBranch: "main" }]);
  t.ci.runs.unshift(
    { id: 10, head: C, tries: [[unit], [unit]] },
    { id: 9, head: B, tries: [[green]] },
  );
  await t.poll();
  expect(await t.jobs()).toMatchObject([{ state: "canceled" }, { state: "queued" }]);
});

test("the same commit is not run again on another day", async () => {
  const t = await setup("github");
  t.ci.runs = [{ id: 8, head: A, tries: [[unit]] }];
  await t.poll();
  t.ci.runs[0]!.tries[1] = [green];
  await t.poll();
  t.ci.runs.unshift({ id: 9, head: A, tries: [[unit]] });
  await t.poll();
  expect(t.ci.reruns).toEqual([8]);
  expect((await t.jobs())[0]!.task).toContain("flakyBefore");
});

test("a failure after the repair was merged is a new one", async () => {
  const t = await setup("github");
  t.ci.runs = [{ id: 8, head: A, tries: [[unit], [unit]] }];
  await t.poll();
  const [first] = await t.jobs();
  await hub.db
    .update(change)
    .set({ state: "merged", mergedAt: sql`now()`, mergedSha: B })
    .where(eq(change.jobId, first!.id));
  t.ci.runs.unshift({ id: 9, head: C, tries: [[unit], [unit]] });
  await t.poll();
  expect(await t.jobs()).toHaveLength(1);
  t.ci.runs.unshift({ id: 10, head: B, tries: [[unit], [unit]] });
  await t.poll();
  expect(await t.jobs()).toHaveLength(2);
});

test.each(kinds)(
  "%s: trying it repairs the newest failure at once, and only once",
  async (kind) => {
    const t = await setup(kind);
    await expect(repairLast(hub, t.owner, t.p.id)).rejects.toThrow("main has no failed run.");
    const run = { id: 8, head: A, tries: [[unit]] as never[] };
    t.ci.runs = [run];
    await t.poll();
    expect((await t.branch())!.state).toBe("rerunning");
    const made = await repairLast(hub, t.owner, t.p.id);
    expect(await repairLast(hub, t.owner, t.p.id)).toEqual(made);
    expect(await t.jobs()).toMatchObject([
      { id: made.id, requestedBy: t.owner.userId, baseSha: null },
    ]);
    run.tries[1] = [unit] as never;
    await t.poll();
    expect(await t.jobs()).toHaveLength(1);
    run.tries[2] = [green] as never;
    await t.poll();
    expect(await t.jobs()).toMatchObject([{ state: "canceled" }]);
    expect((await t.branch())!.state).toBe("flaky");
  },
);

test("a repair somebody asked for is followed until the branch passes, and starts no other", async () => {
  const t = await setup("gitlab", false);
  t.ci.runs = [{ id: 8, head: A, tries: [[unit]] }];
  await t.poll();
  expect(await t.jobs()).toHaveLength(0);
  const first = await repairLast(hub, t.owner, t.p.id);
  await hub.db
    .update(change)
    .set({ state: "merged", mergedAt: sql`now()`, mergedSha: B })
    .where(eq(change.jobId, first.id));
  t.ci.runs.unshift({ id: 9, head: B, tries: [[unit]] });
  await t.poll();
  expect(await t.jobs()).toHaveLength(1);
  expect((await repairLast(hub, t.owner, t.p.id)).id).not.toBe(first.id);
  t.ci.runs.unshift({ id: 10, head: C, tries: [[green]] });
  await t.poll();
  expect(await t.branch()).toMatchObject({ state: "passed", jobId: null });
  expect((await t.jobs())[1]).toMatchObject({ state: "canceled" });
});

test("a failure that is over is replayed on the commit that failed", async () => {
  const t = await setup("gitlab", false);
  t.ci.runs = [
    { id: 9, head: B, tries: [[green]] },
    { id: 8, head: A, tries: [[unit]] },
  ];
  await repairLast(hub, t.owner, t.p.id);
  expect((await t.work("Repaired.")).repository.baseSha).toBe(A);
  expect((await t.row()).pipelines).toEqual({});
});

test("a verdict without a change is a success, and one that is missing is asked for once", async () => {
  const t = await setup("github");
  t.ci.runs = [{ id: 8, head: A, tries: [[unit], [unit]] }];
  await t.poll();
  await t.work("I looked at it.");
  expect(await t.jobs()).toMatchObject([{ state: "queued", followUps: 1 }]);
  const again = await t.work("The registry answers 503.\n\n**Verdict: not ours**");
  expect(again.job.prompt).toContain("gave no verdict");
  expect(await t.jobs()).toMatchObject([{ state: "completed", reason: "Not ours", followUps: 1 }]);
  expect((await t.branch())!.state).toBe("outside");
  // It stays one incident until the branch passes.
  t.ci.runs.unshift({ id: 9, head: B, tries: [[unit]] });
  await t.poll();
  expect((await t.branch())!.state).toBe("outside");
  expect(await t.jobs()).toHaveLength(1);
});

test.each([
  ["Verdict: fixed", "fixed"],
  ["Done.\n\n**Verdict:** flaky, it passed 3 of 20 times.", "flaky"],
  ["- Verdict: Not ours", "not ours"],
  ["Verdict: flaky\nOn second thought.\nVerdict: fixed", "fixed"],
  ["The verdict: flaky", null],
  [null, null],
])("%j reads as %s", (text, verdict) => expect(verdictOf(text)).toBe(verdict));
