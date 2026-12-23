import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import { member } from "../db/auth-schema.ts";
import {
  attempt,
  auditEntry,
  change,
  job,
  jobInput,
  modelConnection,
  outbox,
  agent,
  project,
  jobRequest,
} from "../db/schema.ts";
import { addMember, addNode, addOrganization, openWorld } from "../test/world.ts";
import { newId } from "./core.ts";
import { setNode } from "./fleet.ts";
import { answerRequest, cancelJob, holdJob, messageJob, retryJob, startJob } from "./jobs.ts";
import {
  appendEvents,
  claim,
  finished,
  heartbeat,
  readInputs,
  released,
  started,
  type NodeRow,
} from "./leases.ts";
import { MAX_RECOVERIES, recoverLost } from "./recovery.ts";
import { storeSecret } from "./secrets.ts";
import { listJobs, listRequests, readJob, readJobEvents } from "./views.ts";

const { hub } = await openWorld();
let org: Awaited<ReturnType<typeof addOrganization>>;
let runner: NodeRow;
beforeEach(async () => {
  org = await addOrganization(hub);
  runner = (await addNode(hub, org.owner, org.poolId)).node;
});

const sha = "a".repeat(40);
const start = async (over: Partial<Parameters<typeof startJob>[2]> = {}, key?: string) =>
  (
    await startJob(
      hub,
      org.owner,
      {
        projectId: org.project.id,
        title: "Fix the rounding",
        task: "Totals are off by a cent.",
        ...over,
      },
      key,
    )
  ).job;
const status = (jobId: string) => readJob(hub, org.owner, jobId);
const event = (
  seq: number,
  type:
    | "message"
    | "status"
    | "request"
    | "request_withdrawn"
    | "checkpoint"
    | "command"
    | "tool"
    | "error",
  data: Record<string, unknown>,
) => ({ seq, type, at: new Date().toISOString(), data });
async function run(jobId?: string, by = runner) {
  const given = (await claim(hub, by))!;
  if (jobId) expect(given.job.id).toBe(jobId);
  await started(hub, by, given.attemptId, { leaseToken: given.leaseToken, baseSha: sha });
  return given;
}
const finish = (
  given: { attemptId: string; leaseToken: string },
  over: Partial<Parameters<typeof finished>[3]> = {},
  by = runner,
) =>
  finished(hub, by, given.attemptId, {
    leaseToken: given.leaseToken,
    outcome: "completed",
    summary: "Done.",
    error: null,
    pushed: null,
    lastSeq: 0,
    usage: null,
    ...over,
  });
const expire = (attemptId: string) =>
  hub.db
    .update(attempt)
    .set({ leaseExpiresAt: sql`now() - interval '1 second'` })
    .where(eq(attempt.id, attemptId));

describe("starting", () => {
  test("a repeated request starts one job", async () => {
    const [a, b] = await Promise.all([start({}, "k1"), start({}, "k1")]);
    expect(a.id).toBe(b.id);
  });
  test("numbers count up without gaps under concurrency", async () => {
    const jobs = await Promise.all(Array.from({ length: 6 }, () => start()));
    expect(jobs.map((j) => j.number).toSorted()).toEqual([1, 2, 3, 4, 5, 6]);
  });
  test("a viewer cannot start one, and a stranger cannot see the project", async () => {
    const viewer = await addMember(hub, org.organizationId, "viewer");
    await expect(
      startJob(hub, viewer, { projectId: org.project.id, title: "x", task: "x" }),
    ).rejects.toMatchObject({ kind: "forbidden" });
    const other = await addOrganization(hub);
    await expect(
      startJob(hub, other.owner, { projectId: org.project.id, title: "x", task: "x" }),
    ).rejects.toMatchObject({ kind: "not_found" });
  });
  test("a person's subscription serves only work they start themselves", async () => {
    const anna = await addMember(hub, org.organizationId, "member", "Anna");
    await hub.db.execute(
      sql`update project set policy = policy || '{"personalConnections":true}' where id = ${org.project.id}`,
    );
    const connectionId = newId("con");
    await hub.db.insert(modelConnection).values({
      id: connectionId,
      organizationId: org.organizationId,
      name: "Anna's plan",
      provider: "coding-tool-login",
      credentialKind: "person",
      ownerUserId: anna.userId,
      codingTool: "claude",
      secretId: await storeSecret(
        hub.db,
        hub.config,
        org.organizationId,
        "model-connection",
        "anna-token",
      ),
      wires: [],
      models: [],
    });
    const agentId = newId("prof");
    await hub.db.insert(agent).values({
      id: agentId,
      organizationId: org.organizationId,
      name: "Anna",
      codingTool: "claude",
      connectionId,
      runtimeMode: "auto-accept-edits",
    });
    await expect(start({ agentId })).rejects.toMatchObject({ kind: "invalid" });
    const { job: hers } = await startJob(hub, anna, {
      projectId: org.project.id,
      title: "x",
      task: "x",
      agentId,
    });
    // Nor is anybody else offered what they would be refused.
    await expect(messageJob(hub, org.owner, hers.id, "Go")).rejects.toMatchObject({
      kind: "conflict",
    });
    expect((await readJob(hub, org.owner, hers.id)).actions).not.toContain("message");
    expect((await readJob(hub, anna, hers.id)).actions).toContain("message");
  });
  test("never works on the base branch", async () => {
    await expect(start({ baseBranch: "--upload-pack=evil" })).rejects.toMatchObject({
      kind: "invalid",
    });
  });
});

describe("claiming", () => {
  test("concurrent nodes never get the same job, and the project limit holds", async () => {
    await hub.db
      .update(project)
      .set({ policy: { ...org.project.policy, maxConcurrentJobs: 2 } })
      .where(eq(project.id, org.project.id));
    await Promise.all(Array.from({ length: 5 }, () => start()));
    const nodes = await Promise.all(
      [1, 2, 3, 4].map((n) => addNode(hub, org.owner, org.poolId, {}, `n${n}`)),
    );
    const given = (await Promise.all(nodes.map((n) => claim(hub, n.node)))).filter(
      (a) => a !== null,
    );
    expect(given).toHaveLength(2);
    expect(new Set(given.map((g) => g.job.id)).size).toBe(2);
    const queued = await listJobs(hub, org.owner, { states: ["queued"] });
    expect(queued.jobs[0]!.reason).toContain("2 of 2");
  });
  test("a node of another organization, a drained one and one without the codingTool get nothing", async () => {
    await start();
    const other = await addOrganization(hub);
    expect(await claim(hub, (await addNode(hub, other.owner, other.poolId)).node)).toBeNull();
    expect(
      await claim(
        hub,
        (
          await addNode(
            hub,
            org.owner,
            org.poolId,
            { harnesses: [{ id: "codex", version: "1" }] },
            "codex",
          )
        ).node,
      ),
    ).toBeNull();
    await setNode(hub, org.owner, runner.id, "drain");
    expect(await claim(hub, runner)).toBeNull();
    await setNode(hub, org.owner, runner.id, "resume");
    expect(await claim(hub, runner)).not.toBeNull();
  });
  test("work of someone who lost access is held, not run", async () => {
    const anna = await addMember(hub, org.organizationId, "member", "Anna");
    const { job: row } = await startJob(hub, anna, {
      projectId: org.project.id,
      title: "x",
      task: "x",
    });
    await hub.db.delete(member).where(and(eq(member.userId, anna.userId)));
    expect(await claim(hub, runner)).toBeNull();
    expect(await status(row.id)).toMatchObject({ state: "held" });
  });
  test("a paused project starts nothing", async () => {
    await start();
    await hub.db
      .update(project)
      .set({ pausedAt: new Date() })
      .where(eq(project.id, org.project.id));
    expect(await claim(hub, runner)).toBeNull();
  });
});

describe("running", () => {
  test("a job runs, pushes once and queues one publication", async () => {
    const row = await start();
    const given = await run(row.id);
    await appendEvents(hub, runner, given.attemptId, {
      leaseToken: given.leaseToken,
      events: [event(1, "message", { itemId: "a", text: "Looking." })],
      usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5 },
    });
    const result = { lastSeq: 1, pushed: { branch: row.branch, headSha: sha, files: ["a.ts"] } };
    await finish(given, result);
    // The answer was lost and the node asks again.
    await finish(given, result);
    const view = await status(row.id);
    expect(view).toMatchObject({
      state: "completed",
      summary: "Done.",
      change: { state: "pushed", headSha: sha },
      usage: { inputTokens: 10, outputTokens: 5, costMicroUsd: null },
    });
    expect(
      await hub.db
        .select()
        .from(outbox)
        .where(
          and(eq(outbox.organizationId, org.organizationId), eq(outbox.kind, "change.publish")),
        ),
    ).toHaveLength(1);
  });
  test("events are taken once and never with a gap", async () => {
    const given = await run((await start()).id);
    const send = (...events: ReturnType<typeof event>[]) =>
      appendEvents(hub, runner, given.attemptId, { leaseToken: given.leaseToken, events });
    await send(
      event(1, "message", { itemId: "a", text: "1" }),
      event(2, "message", { itemId: "a", text: "2" }),
    );
    expect(
      await send(
        event(2, "message", { itemId: "a", text: "2" }),
        event(3, "message", { itemId: "a", text: "3" }),
      ),
    ).toEqual({ acked: 3 });
    await expect(send(event(5, "message", { itemId: "a", text: "5" }))).rejects.toMatchObject({
      kind: "sequence_gap",
      detail: { acked: 3 },
    });
    await expect(finish(given, { lastSeq: 9 })).rejects.toMatchObject({ kind: "sequence_gap" });
  });
  test("a request waits for a person, is answered once and reaches the engine", async () => {
    const row = await start();
    const given = await run(row.id);
    await appendEvents(hub, runner, given.attemptId, {
      leaseToken: given.leaseToken,
      events: [
        event(1, "request", { requestId: "r1", kind: "permission", title: "Run npm install" }),
      ],
    });
    expect(await status(row.id)).toMatchObject({ state: "waiting", openRequests: 1 });
    const writer = {
      kind: "service",
      name: "CI",
      organizationId: org.organizationId,
      token: { id: "ci", scopes: ["jobs:write"], projectIds: [org.project.id] },
    } as const;
    // It may not answer, and a message is no answer.
    expect((await readJob(hub, writer, row.id)).actions).toContain("message");
    const [request] = await listRequests(hub, org.owner, { open: true });
    const answers = await Promise.allSettled([
      answerRequest(hub, org.owner, request!.id, { decision: "approve" }),
      answerRequest(hub, org.owner, request!.id, { decision: "deny" }),
    ]);
    expect(answers.filter((a) => a.status === "fulfilled")).toHaveLength(1);
    expect(await status(row.id)).toMatchObject({ state: "running", openRequests: 0 });
    const { inputs } = await readInputs(hub, runner, given.attemptId, given.leaseToken, 0);
    expect(inputs).toMatchObject([{ kind: "answer", requestId: "r1" }]);
  });
  test("nothing that outlives one act is offered or taken", async () => {
    const row = await start();
    const given = await run(row.id);
    const options = ["accept", "acceptForSession", "acceptAlways", "decline"];
    await appendEvents(hub, runner, given.attemptId, {
      leaseToken: given.leaseToken,
      events: [
        event(1, "request", {
          requestId: "r1",
          kind: "permission",
          title: "npm test",
          options: options.map((id) => ({ id, label: id })),
        }),
      ],
    });
    const [request] = await listRequests(hub, org.owner, { open: true });
    expect(request!.options.map((o) => o.id)).toEqual(["accept", "decline"]);
    const answer = (optionId: string) =>
      answerRequest(hub, org.owner, request!.id, { decision: "approve", optionIds: [optionId] });
    for (const id of ["acceptForSession", "acceptAlways"])
      await expect(answer(id)).rejects.toMatchObject({ kind: "invalid" });
    await answer("accept");
  });
  test("a question takes several options only where it says so", async () => {
    const row = await start();
    const given = await run(row.id);
    const options = ["Email", "Slack"].map((label, id) => ({ id: String(id), label }));
    const ask = { kind: "question", title: "Where to?", options };
    await appendEvents(hub, runner, given.attemptId, {
      leaseToken: given.leaseToken,
      events: [
        event(1, "request", { ...ask, requestId: "one" }),
        event(2, "request", { ...ask, requestId: "many", multiple: true }),
      ],
    });
    const open = await listRequests(hub, org.owner, { open: true });
    const [one, many] = [false, true].map((multiple) => open.find((r) => r.multiple === multiple)!);
    const both = { decision: "answer" as const, optionIds: ["0", "1"] };
    await expect(answerRequest(hub, org.owner, one!.id, both)).rejects.toMatchObject({
      kind: "invalid",
    });
    await answerRequest(hub, org.owner, many!.id, both);
    const { inputs } = await readInputs(hub, runner, given.attemptId, given.leaseToken, 0);
    expect(inputs).toMatchObject([{ kind: "answer", requestId: "many", optionIds: ["0", "1"] }]);
  });
  test("a canceled job hears nothing of the models that are closed to it", async () => {
    const row = await start();
    const given = await run(row.id);
    await cancelJob(hub, org.owner, row.id);
    const { acked } = await appendEvents(hub, runner, given.attemptId, {
      leaseToken: given.leaseToken,
      events: [
        event(1, "error", { message: "The agent's sign-in was refused.", signInRefused: true }),
        event(2, "message", { itemId: "m", text: "API Error: 401 This attempt is over." }),
        event(3, "error", { message: "API Error: 401" }),
        event(4, "error", { message: "Its newest work could not be saved." }),
      ],
    });
    expect(acked).toBe(4);
    const said = await readJobEvents(hub, org.owner, row.id, {});
    expect(
      said.flatMap((e) => (["error", "message"].includes(e.type) ? [e.data.message] : [])),
    ).toEqual(["Its newest work could not be saved."]);
  });
  test("a request the agent takes back expires, and the job goes on", async () => {
    const row = await start();
    const given = await run(row.id);
    const send = (...events: ReturnType<typeof event>[]) =>
      appendEvents(hub, runner, given.attemptId, { leaseToken: given.leaseToken, events });
    await send(
      event(1, "request", { requestId: "r1", kind: "permission", title: "One" }),
      event(2, "request", { requestId: "r2", kind: "permission", title: "Two" }),
    );
    // Another one is still open, so the job still waits.
    await send(
      event(3, "request_withdrawn", { requestId: "r1" }),
      event(4, "status", { phase: "working" }),
    );
    expect(await status(row.id)).toMatchObject({ state: "waiting", openRequests: 1 });
    await send(
      event(5, "request_withdrawn", { requestId: "r2" }),
      event(6, "request_withdrawn", { requestId: "never asked" }),
      event(7, "status", { phase: "working" }),
    );
    expect(await status(row.id)).toMatchObject({ state: "running", openRequests: 0 });
    for (const { id } of await listRequests(hub, org.owner, { open: false }))
      await expect(
        answerRequest(hub, org.owner, id, { decision: "approve" }),
      ).rejects.toMatchObject({ kind: "conflict" });
  });
  test("taking back a request changes nothing after someone answered", async () => {
    const row = await start();
    const given = await run(row.id);
    const send = (e: ReturnType<typeof event>) =>
      appendEvents(hub, runner, given.attemptId, { leaseToken: given.leaseToken, events: [e] });
    await send(event(1, "request", { requestId: "r1", kind: "permission", title: "One" }));
    const [request] = await listRequests(hub, org.owner, { open: true });
    await answerRequest(hub, org.owner, request!.id, { decision: "approve" });
    await send(event(2, "request_withdrawn", { requestId: "r1" }));
    const [after] = await hub.db.select().from(jobRequest).where(eq(jobRequest.id, request!.id));
    expect(after).toMatchObject({ state: "answered", answer: { decision: "approve" } });
    expect(await status(row.id)).toMatchObject({ state: "running" });
  });
  test("a request belongs to its attempt: another job or a lost lease cannot take it back", async () => {
    const [one, two] = [await start(), await start()];
    const mine = await run(one.id);
    await appendEvents(hub, runner, mine.attemptId, {
      leaseToken: mine.leaseToken,
      events: [event(1, "request", { requestId: "r1", kind: "permission", title: "One" })],
    });
    const other = await run(two.id);
    await appendEvents(hub, runner, other.attemptId, {
      leaseToken: other.leaseToken,
      events: [event(1, "request_withdrawn", { requestId: "r1" })],
    });
    await expect(
      appendEvents(hub, runner, mine.attemptId, {
        leaseToken: other.leaseToken,
        events: [event(2, "request_withdrawn", { requestId: "r1" })],
      }),
    ).rejects.toMatchObject({ kind: "lease_lost" });
    expect(await status(one.id)).toMatchObject({ state: "waiting", openRequests: 1 });
  });
  test("a message sent while the agent finishes sends it back", async () => {
    const row = await start();
    const given = await run(row.id);
    await messageJob(hub, org.owner, row.id, "Also cover refunds.");
    await finish(given);
    expect(await status(row.id)).toMatchObject({ state: "queued" });
    expect((await claim(hub, runner))!.job.prompt).toContain("Also cover refunds.");
  });
  test("a canceled job's node can change nothing more", async () => {
    const row = await start();
    const given = await run(row.id);
    await cancelJob(hub, org.owner, row.id);
    await finish(given, { pushed: { branch: row.branch, headSha: sha, files: [] } });
    expect(await status(row.id)).toMatchObject({ state: "canceled", change: { state: "none" } });
    expect(
      (
        await heartbeat(hub, runner, {
          machine: runner.machine,
          attempts: [given],
          lastError: null,
        })
      ).attempts[0]!.held,
    ).toBe(false);
  });
});

describe("recovering", () => {
  test("a silent node's job continues elsewhere from its checkpoint, and the old node is fenced", async () => {
    const row = await start();
    const given = await run(row.id);
    const ref = `refs/lictory-shift/${row.id}/1/1`;
    await appendEvents(hub, runner, given.attemptId, {
      leaseToken: given.leaseToken,
      events: [
        event(1, "checkpoint", { ref, sha }),
        event(2, "checkpoint", { ref: "refs/heads/main", sha }),
      ],
    });
    await expire(given.attemptId);
    expect(await Promise.all([recoverLost(hub), recoverLost(hub)]).then(([a, b]) => a + b)).toBe(1);
    expect(await status(row.id)).toMatchObject({ state: "queued" });
    await hub.db.update(job).set({ notBefore: null }).where(eq(job.id, row.id));
    const second = await addNode(hub, org.owner, org.poolId, {}, "node-2");
    const next = await run(row.id, second.node);
    expect(next).toMatchObject({ generation: 2, repository: { resumeRef: ref } });
    await expect(
      finish(given, {
        lastSeq: 2,
        pushed: { branch: row.branch, headSha: "b".repeat(40), files: [] },
      }),
    ).rejects.toMatchObject({ kind: "lease_lost" });
    await finish(next, { pushed: { branch: row.branch, headSha: sha, files: [] } }, second.node);
    expect(await status(row.id)).toMatchObject({
      state: "completed",
      change: { headSha: sha },
      attempts: [{ state: "lost" }, { state: "completed" }],
    });
  });
  test("stops after losing several machines in a row", async () => {
    const row = await start();
    for (let i = 0; i <= MAX_RECOVERIES; i++) {
      await hub.db.update(job).set({ notBefore: null }).where(eq(job.id, row.id));
      const given = await run(row.id);
      await released(hub, runner, given.attemptId, {
        leaseToken: given.leaseToken,
        reason: "The disk is full.",
        lastSeq: 0,
      });
    }
    expect(await status(row.id)).toMatchObject({ state: "failed" });
    await retryJob(hub, org.owner, row.id);
    expect(await status(row.id)).toMatchObject({ state: "queued" });
  });
  test("a quarantined node loses its jobs at once", async () => {
    const row = await start();
    await run(row.id);
    await setNode(hub, org.owner, runner.id, "quarantine");
    await recoverLost(hub);
    expect(await status(row.id)).toMatchObject({ state: "queued" });
  });
});

describe("after the end", () => {
  test("a finished job can be sent back until its change merged", async () => {
    const row = await start();
    await finish(await run(row.id));
    await messageJob(hub, org.owner, row.id, "Use banker's rounding.");
    const given = await run(row.id);
    expect(given.job.prompt).toContain("banker's rounding");
    await finish(given);
    await hub.db.update(change).set({ state: "merged" }).where(eq(change.jobId, row.id));
    await expect(messageJob(hub, org.owner, row.id, "More")).rejects.toMatchObject({
      kind: "conflict",
    });
  });
  test("steps outside the state machine are refused", async () => {
    const row = await start();
    await holdJob(hub, org.owner, row.id);
    await expect(holdJob(hub, org.owner, row.id)).rejects.toMatchObject({ kind: "conflict" });
    await expect(retryJob(hub, org.owner, row.id)).rejects.toMatchObject({ kind: "conflict" });
  });
  test("the audit log cannot be rewritten", async () => {
    await start();
    await expect(
      hub.db.delete(auditEntry).where(eq(auditEntry.organizationId, org.organizationId)),
    ).rejects.toThrow();
  });
  test("two organizations with the same work never see or touch each other's", async () => {
    const other = await addOrganization(hub);
    const machines = [runner, (await addNode(hub, other.owner, other.poolId)).node];
    const tenants = [org, other];
    const ids: string[] = [];
    for (const [i, { owner, project: p }] of tenants.entries()) {
      const { job: row } = await startJob(hub, owner, { projectId: p.id, title: "A", task: "B" });
      ids.push(row.id);
      const given = await run(row.id, machines[i]);
      await messageJob(hub, owner, row.id, "And the tests, please.");
      const { inputs } = await readInputs(hub, machines[i]!, given.attemptId, given.leaseToken, 0);
      expect(inputs).toHaveLength(1);
      // The other's machine knows the attempt and its token, and still gets nothing.
      await expect(
        readInputs(hub, machines[1 - i]!, given.attemptId, given.leaseToken, 0),
      ).rejects.toThrow();
    }
    for (const [i, { organizationId, owner }] of tenants.entries()) {
      const theirs = ids[1 - i]!;
      const rows = await hub.db
        .select()
        .from(jobInput)
        .where(eq(jobInput.organizationId, organizationId));
      expect(rows.map((r) => r.jobId)).toEqual([ids[i]]);
      expect((await listJobs(hub, owner, {})).jobs.map((j) => j.id)).toEqual([ids[i]]);
      for (const tried of [
        () => readJob(hub, owner, theirs),
        () => messageJob(hub, owner, theirs, "Mine now."),
        () => cancelJob(hub, owner, theirs),
        () =>
          startJob(hub, owner, { projectId: tenants[1 - i]!.project.id, title: "x", task: "x" }),
      ])
        await expect(tried()).rejects.toMatchObject({ kind: "not_found" });
    }
  });
});

test("only a changed policy makes a new policy version", async () => {
  const { updateProject, readProject } = await import("./projects.ts");
  const view = await readProject(hub, org.owner, org.project.id);
  await updateProject(hub, org.owner, org.project.id, { ...view, name: "Renamed" });
  expect((await readProject(hub, org.owner, org.project.id)).policyVersion).toBe(1);
  await updateProject(hub, org.owner, org.project.id, {
    ...view,
    policy: { ...view.policy, maxFollowUps: 1 },
  });
  expect((await readProject(hub, org.owner, org.project.id)).policyVersion).toBe(2);
});
test("recovery tells both kinds of agent about later commands and warns the next approver", async () => {
  const row = await start();
  const a = await run(row.id);
  const command = "make release";
  const request = {
    requestId: "publish",
    kind: "permission",
    title: command,
    action: { kind: "command", request: command },
  };
  await appendEvents(hub, runner, a.attemptId, {
    leaseToken: a.leaseToken,
    events: [
      event(1, "command", { itemId: "old", command: "make check", status: "completed" }),
      event(2, "checkpoint", { ref: `refs/lictory-shift/${row.id}/1/1`, sha }),
      event(3, "request", request),
    ],
  });
  const [asked] = await listRequests(hub, org.owner, { open: true });
  await answerRequest(hub, org.owner, asked!.id, { decision: "approve" });
  await readInputs(hub, runner, a.attemptId, a.leaseToken, 1);
  await appendEvents(hub, runner, a.attemptId, {
    leaseToken: a.leaseToken,
    events: [
      event(4, "command", { itemId: "push", command, status: "running" }),
      event(5, "command", {
        itemId: "push",
        command,
        status: "completed",
        exitCode: 0,
        output: "release-123",
      }),
      event(6, "tool", { itemId: "t", name: "deploy", status: "failed", output: "missing-456" }),
    ],
  });
  await expire(a.attemptId);
  await recoverLost(hub);
  await hub.db.update(job).set({ notBefore: null }).where(eq(job.id, row.id));
  const b = await run(row.id);
  for (const prompt of [b.job.prompt, b.job.continuation!]) {
    expect(prompt).not.toContain("make check");
    expect(prompt.match(/make release/g)).toHaveLength(1);
    expect(prompt).toContain("release-123");
    expect(prompt).toContain("missing-456");
  }
  await appendEvents(hub, runner, b.attemptId, {
    leaseToken: b.leaseToken,
    events: [event(1, "request", request)],
  });
  const [repeat] = await listRequests(hub, org.owner, { open: true });
  expect(repeat!.detail).toContain("0");
  expect(repeat!.action).toEqual(request.action);
});

test("an expired lease on a machine still reporting does not announce a machine loss", async () => {
  const row = await start();
  const given = await run(row.id);
  await expire(given.attemptId);
  await recoverLost(hub);
  const events = await readJobEvents(hub, org.owner, row.id, {});
  expect(events.some((e) => e.type === "lost")).toBe(false);
  expect((await status(row.id)).state).toBe("queued");
});
