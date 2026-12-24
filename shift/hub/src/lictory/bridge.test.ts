import { createServer } from "node:http";
import { once } from "node:events";
import { saveConnection } from "../domain/connections.ts";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { member } from "../db/auth-schema.ts";
import {
  attempt,
  connection,
  job,
  lictorySession,
  node,
  outbox,
  agent,
  project,
} from "../db/schema.ts";
import { newId, write } from "../domain/core.ts";
import { answerRequest, cancelJob, messageJob, startJob } from "../domain/jobs.ts";
import { emergencyStop } from "../domain/fleet.ts";
import { readUsage } from "../domain/usage.ts";
import { listRequests, readJob } from "../domain/views.ts";
import {
  appendEvents,
  claim,
  finished,
  heartbeat,
  readInputs,
  released,
  started,
} from "../domain/leases.ts";
import { recoverLost } from "../domain/recovery.ts";
import type { NodeEventType } from "@lictory/shift-contracts";
import { lictoryConnection, lictoryRepositories } from "@lictory/shift-contracts/lictory";
import { lictory } from "../routes/lictory.ts";
import { router, failed } from "../routes/kit.ts";
import { listProjects, setProjectPaused, updateProject } from "../domain/projects.ts";
import { addMember, addNode, addOrganization, openWorld } from "../test/world.ts";
import {
  allowRepositories,
  connect,
  disconnect,
  handOver,
  listConnections,
  reconnect,
} from "./connections.ts";
import { lictoryServers, runConnection } from "./effects.ts";
import { server } from "../test/lictory.ts";

const { hub, app } = await openWorld({ SHIFT_URL: "https://shift.example.test" });
let remote: Awaited<ReturnType<typeof server>>;
let org: Awaited<ReturnType<typeof addOrganization>>;
let machine: Awaited<ReturnType<typeof addNode>>;
let id: string;
const sha = "a".repeat(40);
const tick = () => runConnection(hub, org.organizationId, id);
const link = (by = org.owner, repositories: string[] = [], over = {}) =>
  connect(hub, by, { url: remote.url, token: remote.token, repositories, ...over });
const allow = (...repositories: string[]) =>
  allowRepositories(hub, org.owner, id, lictoryRepositories.parse({ repositories }));
const shown = async () => (await listConnections(hub, org.owner))[0]!;
const jobs = () => hub.db.select().from(job).where(eq(job.organizationId, org.organizationId));
/** What a node reports of one attempt, with its own event numbers. */
function speaker(a: Awaited<ReturnType<typeof start>>, node = machine.node) {
  const { attemptId, leaseToken } = a;
  let seq = 0;
  const say = (type: NodeEventType, data: Record<string, unknown>) =>
    appendEvents(hub, node, attemptId, {
      leaseToken,
      events: [{ seq: ++seq, type, at: new Date().toISOString(), data }],
    });
  const inputs = async (after = a.inputCursor) =>
    (await readInputs(hub, node, attemptId, leaseToken, after)).inputs;
  return {
    say,
    inputs,
    /** Its turn is complete, having heard everything so far. */
    done: async () => {
      const heard = (await inputs()).at(-1)?.seq ?? a.inputCursor;
      await inputs(heard);
      await say("status", { phase: "idle", done: heard });
    },
    release: (over: Partial<Parameters<typeof released>[3]>) =>
      released(hub, node, attemptId, { leaseToken, lastSeq: seq, reason: "Down.", ...over }),
    end: (over: Partial<Parameters<typeof finished>[3]> = {}) =>
      finished(hub, node, attemptId, {
        leaseToken,
        lastSeq: seq,
        outcome: "completed",
        error: null,
        summary: "Ready",
        pushed: null,
        usage: null,
        ...over,
      }),
  };
}
const phases = () => remote.events.map((e) => e.data.phase).filter(Boolean);
const backdate = (jobId: string, minutes: number) =>
  hub.db
    .update(job)
    .set({ stateSince: sql`now()-make_interval(mins => ${minutes})`, notBefore: null })
    .where(eq(job.id, jobId));
/** Someone retries the session in Lictory, or it came out of the queue again. */
const again = () => {
  remote.queued = true;
  return tick();
};
async function start() {
  await tick();
  const work = await claim(hub, machine.node);
  expect(work).toBeTruthy();
  await started(hub, machine.node, work!.attemptId, { leaseToken: work!.leaseToken, baseSha: sha });
  return work!;
}
const request = (seq: number) => ({
  seq,
  at: new Date().toISOString(),
  type: "request" as const,
  data: {
    kind: "permission",
    requestId: "req" + seq,
    title: "Read config",
    action: { path: "app.ts" },
  },
});
beforeEach(async () => {
  remote = await server();
  org = await addOrganization(hub);
  machine = await addNode(hub, org.owner, org.poolId);
  remote.task.agent.fleetAgentId = org.agentId;
  ({ id } = await link());
  await handOver(hub, org.owner, id, { projectId: org.project.id });
});
afterEach(() => {
  remote.close();
  expect(remote.invalid).toEqual([]);
});

test("one claim under contention, one job after a lost start, one completion after lost acknowledgements", async () => {
  remote.lose = "start";
  await Promise.all([tick(), tick()]);
  expect(remote.claims).toBe(1);
  expect(await jobs()).toHaveLength(1);
  const a = await start();
  expect(a.job.prompt).toContain(remote.task.guidance);
  expect((await jobs())[0]!.task).not.toContain(remote.task.guidance);
  expect(a.job.prompt).not.toContain("Shift pushes");
  expect(JSON.stringify(a)).not.toContain(remote.task.lictory.token);
  expect(remote.beats[0]).toMatchObject({ maxSessions: 4, harnesses: [] });
  const { attemptId, leaseToken } = a;
  await appendEvents(hub, machine.node, attemptId, {
    leaseToken,
    events: [
      {
        seq: 1,
        type: "message",
        at: new Date().toISOString(),
        data: { itemId: "m", text: "Ready" },
      },
    ],
  });
  remote.lose = "events";
  await tick();
  await tick();
  expect(await jobs()).toHaveLength(1);
  expect(remote.events.filter((e) => e.type === "message")).toHaveLength(1);
  expect((await jobs())[0]).toMatchObject({
    authority: "lictory",
    sourceKey: remote.task.sessionId,
  });
  await expect(
    startJob(hub, org.owner, { projectId: org.project.id, title: "Duplicate", task: "Duplicate" }),
  ).rejects.toMatchObject({ kind: "conflict" });
  await finished(hub, machine.node, attemptId, {
    leaseToken,
    lastSeq: 1,
    outcome: "completed",
    error: null,
    summary: "Ready",
    pushed: { branch: a.repository.branch, headSha: sha, files: [] },
    usage: { inputTokens: 40, outputTokens: 20, cachedInputTokens: 10 },
  });
  remote.gap = true;
  await tick();
  expect(remote.completions).toHaveLength(0);
  remote.lose = "complete";
  await tick();
  expect(remote.completions).toHaveLength(1);
  expect(remote.completions[0]).toMatchObject({
    branch: remote.task.repository!.branch,
    outcome: "completed",
    lastSeq: remote.events.length,
    usage: { inputTokens: 40, outputTokens: 20 },
  });
  expect(remote.completions[0]).toMatchObject({ headSha: sha, summary: "Ready" });
  expect(remote.replays).toBe(1);
  expect(remote.events.map((e) => e.seq)).toEqual(remote.events.map((_, i) => i + 1));
  const effects = await hub.db
    .select()
    .from(outbox)
    .where(eq(outbox.organizationId, org.organizationId));
  expect(effects.map((e) => e.kind)).not.toContain("change.publish");
});

test("a message waits for the last answer in Lictory", async () => {
  const a = await start();
  await appendEvents(hub, machine.node, a.attemptId, {
    leaseToken: a.leaseToken,
    events: [request(1)],
  });
  await tick();
  const requestId = remote.events.find((e) => e.type === "approval_request")!.data.requestId;
  remote.inputs = [{ seq: 1, kind: "message", data: { text: "Check taxes" } }];
  await tick();
  expect(await speaker(a).inputs()).toEqual([]);
  remote.inputs.push({ seq: 2, kind: "approval_answer", data: { requestId, decision: "approve" } });
  await tick();
  expect(await speaker(a).inputs()).toMatchObject([
    { kind: "answer", decision: "approve" },
    { kind: "message", text: "Check taxes" },
  ]);
});

test("people answer and steer in Lictory alone, and Shift says who did", async () => {
  const a = await start();
  await appendEvents(hub, machine.node, a.attemptId, {
    leaseToken: a.leaseToken,
    events: [request(1), request(2)],
  });
  await tick();
  const asks = remote.events.filter((e) => e.type === "approval_request");
  const [first, second] = asks.map((e) => String(e.data.requestId));
  await expect(answerRequest(hub, org.owner, first!, { decision: "deny" })).rejects.toMatchObject({
    kind: "conflict",
  });
  await expect(messageJob(hub, org.owner, a.job.id, "Stop")).rejects.toMatchObject({
    kind: "conflict",
  });
  await expect(cancelJob(hub, org.owner, a.job.id)).rejects.toMatchObject({ kind: "conflict" });
  remote.inputs = [
    {
      seq: 2,
      kind: "approval_answer",
      data: { requestId: second, decision: "approve", byName: "Ada" },
    },
    { seq: 1, kind: "approval_answer", data: { requestId: first, decision: "deny" } },
    { seq: 3, kind: "message", data: { authorName: "Ada", text: "Check taxes" } },
    { seq: 3, kind: "message", data: { authorName: "Ada", text: "Check taxes" } },
    // A second answer to a request that is closed changes nothing.
    { seq: 4, kind: "approval_answer", data: { requestId: first, decision: "approve" } },
    { seq: 5, kind: "interrupt", data: {} },
  ];
  await tick();
  await tick();
  const inputs = await readInputs(hub, machine.node, a.attemptId, a.leaseToken, 0);
  expect(inputs.inputs).toMatchObject([
    { kind: "answer", decision: "deny" },
    { kind: "answer", decision: "approve" },
    { kind: "message", text: "Check taxes", from: "Ada in Lictory" },
    { kind: "interrupt" },
  ]);
  expect(remote.events.some((e) => e.type === "error")).toBe(false);
  const requests = await listRequests(hub, org.owner, { jobId: a.job.id });
  expect(requests.map((r) => r.answeredBy?.name).toSorted()).toEqual(["Ada in Lictory", "Lictory"]);
  expect((await readJob(hub, org.owner, a.job.id)).steps).toEqual([]);
  // A cancel ends the claim, and the job with it.
  Object.assign(remote, { held: false, status: "canceled" });
  await tick();
  expect((await jobs())[0]).toMatchObject({ state: "canceled", reason: "Canceled in Lictory." });
  expect(remote.completions).toEqual([]);
});

test("an outage spools events, takeover resumes them and session revocation fences a live node", async () => {
  const a = await start();
  remote.offline = true;
  await tick();
  expect((await listConnections(hub, org.owner))[0]?.health).toBe("offline");
  await appendEvents(hub, machine.node, a.attemptId, {
    leaseToken: a.leaseToken,
    events: [request(1)],
  });
  remote.offline = false;
  await hub.db
    .update(connection)
    .set({ runnerOwner: randomUUID(), runnerUntil: sql`now()+interval '20 seconds'` })
    .where(eq(connection.id, id));
  const before = remote.requests;
  await tick();
  expect(remote.requests).toBe(before);
  await hub.db
    .update(connection)
    .set({ runnerUntil: sql`now()-interval '1 second'` })
    .where(eq(connection.id, id));
  await runConnection({ ...hub }, org.organizationId, id);
  expect(remote.events.some((e) => e.type === "approval_request")).toBe(true);
  remote.held = false;
  await tick();
  await expect(readInputs(hub, machine.node, a.attemptId, a.leaseToken, 0)).rejects.toMatchObject({
    kind: "lease_lost",
  });
  expect((await jobs())[0]?.state).toBe("canceled");
});

test("revoked runner stops its jobs and can only reconnect to its organization", async () => {
  await start();
  remote.revoked = true;
  await tick();
  expect((await jobs())[0]?.state).toBe("canceled");
  expect((await listConnections(hub, org.owner))[0]?.health).toBe("disconnected");
  const orgId = remote.task.organizationId;
  remote.task.organizationId = randomUUID();
  const { token } = remote;
  await expect(reconnect(hub, org.owner, id, token)).rejects.toMatchObject({ kind: "invalid" });
  // The refused token is still good: nothing was registered with it.
  remote.task.organizationId = orgId;
  remote.revoked = false;
  await reconnect(hub, org.owner, id, token);
  await tick();
  expect(await shown()).toMatchObject({ health: "online", repositories: [{ listed: true }] });
});

test("a 401 that Lictory did not send ends nothing", async () => {
  await start();
  remote.walled = true;
  await tick();
  expect((await jobs())[0]?.state).toBe("running");
  const offline = await shown();
  expect(offline.health).toBe("offline");
  expect(offline.problem).toMatch(/sign-in/);
  remote.walled = false;
  await tick();
  expect(await shown()).toMatchObject({ health: "online", problem: null });
  expect((await jobs())[0]?.state).toBe("running");
});

test("a lost node can be replaced only within the Lictory lease", async () => {
  const a = await start();
  await hub.db
    .update(attempt)
    .set({ leaseExpiresAt: sql`now()-interval '1 minute'` })
    .where(eq(attempt.id, a.attemptId));
  await recoverLost(hub);
  await hub.db.update(job).set({ notBefore: null }).where(eq(job.id, a.job.id));
  const next = await claim(hub, machine.node);
  expect(next?.job.id).toBe(a.job.id);
  expect(next?.generation).toBe(2);
  await hub.db
    .update(lictorySession)
    .set({ expiresAt: sql`now()-interval '1 second'` })
    .where(eq(lictorySession.jobId, a.job.id));
  const result = await heartbeat(hub, machine.node, {
    machine: machine.node.machine,
    lastError: null,
    attempts: [next!],
  });
  expect(result.attempts[0]?.held).toBe(false);
  await expect(
    started(hub, machine.node, next!.attemptId, { leaseToken: next!.leaseToken, baseSha: sha }),
  ).rejects.toMatchObject({ kind: "lease_lost" });
  // Only Lictory ends the claim. A hub that was away for a while goes on with it.
  await tick();
  await started(hub, machine.node, next!.attemptId, { leaseToken: next!.leaseToken, baseSha: sha });
  Object.assign(remote, { held: false, status: "queued" });
  await tick();
  expect((await jobs())[0]?.state).toBe("canceled");
});

test("the supervisor receives a ticket instead of the Lictory git credential", async () => {
  remote.auth = {
    username: "git",
    password: randomUUID(),
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  };
  const a = await start();
  expect(JSON.stringify(a)).not.toContain(remote.auth.password);
  const get = () =>
    app.request("/node/v1/attempts/" + a.attemptId + "/git-credential", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + machine.credential,
      },
      body: JSON.stringify({ leaseToken: a.leaseToken, purpose: "read" }),
    });
  const issued = await get();
  expect(issued.status).toBe(200);
  expect(await issued.text()).not.toContain(remote.auth.password);
  expect(a.repository.cloneUrl.startsWith(hub.config.SHIFT_URL + "/")).toBe(true);
  await disconnect(hub, org.owner, id);
  expect((await get()).status).toBe(409);
  expect(JSON.stringify(await listConnections(hub, org.owner))).not.toContain(remote.auth.password);
});

test("another tenant and a member cannot manage this connection or map a foreign project", async () => {
  const other = await addOrganization(hub);
  const member = await addMember(hub, org.organizationId, "member");
  await expect(disconnect(hub, other.owner, id)).rejects.toMatchObject({ kind: "not_found" });
  await expect(handOver(hub, org.owner, id, { projectId: other.project.id })).rejects.toMatchObject(
    { kind: "not_found" },
  );
  await expect(allowRepositories(hub, other.owner, id, { repositories: [] })).rejects.toMatchObject(
    { kind: "not_found" },
  );
  await expect(allowRepositories(hub, member, id, { repositories: [] })).rejects.toMatchObject({
    kind: "forbidden",
  });
  await expect(listConnections(hub, member)).rejects.toMatchObject({ kind: "forbidden" });
  expect(await listConnections(hub, other.owner)).toEqual([]);
  expect(JSON.stringify(await listConnections(hub, org.owner))).not.toContain(remote.token);
});

test("questions never approve actions and out-of-order gaps commit nothing", async () => {
  const a = await start();
  const question = {
    ...request(1),
    data: { kind: "question", requestId: "q", title: "Which branch?" },
  };
  await appendEvents(hub, machine.node, a.attemptId, {
    leaseToken: a.leaseToken,
    events: [question],
  });
  await tick();
  const ask = remote.events.find((e) => e.type === "approval_request")!;
  expect(ask.data.tool).toBeUndefined();
  remote.inputs = [
    {
      seq: 2,
      kind: "approval_answer",
      data: { requestId: ask.data.requestId, decision: "answer", note: "Main" },
    },
  ];
  await tick();
  expect((await readInputs(hub, machine.node, a.attemptId, a.leaseToken, 0)).inputs).toEqual([]);
  // Approving a question is an answer to it, and the later one came too late.
  remote.inputs.push({
    seq: 1,
    kind: "approval_answer",
    data: { requestId: ask.data.requestId, decision: "approve" },
  });
  await tick();
  expect((await readInputs(hub, machine.node, a.attemptId, a.leaseToken, 0)).inputs).toMatchObject([
    { decision: "answer", text: "Yes." },
  ]);
});

test("Lictory hears each thing once, whole, and in its own words", async () => {
  const a = await start();
  const at = new Date().toISOString();
  const tool = { itemId: "t", name: "Read", input: { path: "a.ts" } };
  const ask = (requestId: string, kind: string, request: string) => ({
    kind: "permission",
    requestId,
    title: request,
    action: { kind, request },
  });
  const said = [
    ["message", { itemId: "m", text: "I will", partial: true }],
    ["message", { itemId: "m", text: "I will read it." }],
    ["tool", { ...tool, status: "running" }],
    ["tool", { ...tool, status: "completed", output: "x" }],
    ["command", { itemId: "c", command: "npm test", status: "running" }],
    ["error", { message: "The model is busy.", retryable: true }],
    [
      "file_change",
      { files: [{ path: "a.ts", kind: "modify" }], diff: "diff --git a/a.ts b/a.ts\n" },
    ],
    ["request", ask("r1", "command", "npm test")],
    ["request", ask("r2", "file-change", "update a.ts")],
  ] as const;
  await appendEvents(hub, machine.node, a.attemptId, {
    leaseToken: a.leaseToken,
    events: said.map(([type, data], i) => ({ seq: i + 1, type, at, data })),
  });
  await tick();
  const loud = () =>
    remote.events.filter((e) => e.type !== "status" || ("message" in e.data && e.data.message));
  const from = loud().findIndex((e) => e.type === "message");
  expect(loud().slice(from)).toMatchObject([
    { type: "message", data: { text: "I will read it." } },
    { type: "tool_call", data: { callId: "t" } },
    { type: "tool_result", data: { callId: "t" } },
    { type: "status", data: { phase: "retrying", message: "The model is busy." } },
    {
      type: "file_change",
      data: { changes: [{ path: "a.ts" }], diff: "diff --git a/a.ts b/a.ts\n" },
    },
    { type: "approval_request", data: { input: { command: "npm test" } } },
    { type: "approval_request", data: { tool: "Edit", input: "update a.ts" } },
  ]);
  const before = loud().length;
  remote.inputs = remote.events
    .filter((e) => e.type === "approval_request")
    .map((e, i) => ({
      seq: i + 1,
      kind: "approval_answer",
      data: { requestId: e.data.requestId, decision: "approve", byName: "Ada" },
    }));
  await tick();
  await tick();
  expect((await readInputs(hub, machine.node, a.attemptId, a.leaseToken, 0)).inputs).toHaveLength(
    2,
  );
  expect(loud()).toHaveLength(before);
});

test("the console hears when Lictory is reached, lost and reached again", async () => {
  let heard = 0;
  // Notices arrive in the order of their commits, so this one ends what a step made.
  const since = async () => {
    const mark = randomUUID();
    const arrived = hub.bus.wait((e) => e.id === mark, 5000);
    await write(hub, org.organizationId, (w) => w.notify("settings", mark));
    expect(await arrived).toBe(true);
    const count = heard;
    heard = 0;
    return count;
  };
  const stop = hub.bus.subscribe((e) => {
    if (e.topic === "settings" && e.id === id) heard++;
  });
  await since();
  const after = async () => (await tick(), await since());
  expect([await after(), await after()]).toEqual([1, 0]);
  remote.offline = true;
  expect([await after(), await after()]).toEqual([1, 0]);
  remote.offline = false;
  expect([await after(), await after()]).toEqual([1, 0]);
  stop();
});

test("ordered batches keep event and byte limits across worker cycles", async () => {
  const a = await start();
  const events = Array.from({ length: 200 }, (_, i) => ({
    seq: i + 1,
    type: "message" as const,
    at: new Date().toISOString(),
    data: { itemId: "m", text: "x".repeat(3000) },
  }));
  await appendEvents(hub, machine.node, a.attemptId, { leaseToken: a.leaseToken, events });
  await tick();
  expect(remote.events.length).toBeLessThan(200);
  await tick();
  expect(remote.events.filter((e) => e.type === "message")).toHaveLength(200);
});

test("an assignment lost before receipt starts when Lictory hands it out again", async () => {
  remote.lose = "claim";
  await tick();
  expect(await jobs()).toHaveLength(0);
  remote.queued = true;
  const a = await start();
  expect(a.generation).toBe(1);
  expect(await jobs()).toHaveLength(1);
});

test("the console API exposes runner grants and scoped health without credentials", async () => {
  const api = router()
    .basePath("/api/v1")
    .use(async (c, next) => {
      c.set("principal", org.owner);
      c.set("hub", hub);
      await next();
    })
    .route("/", lictory);
  api.onError(failed);
  await tick();
  const path = "/api/v1/lictory/connections";
  const response = await api.request(path);
  expect(response.status).toBe(200);
  const result = (await response.json()) as { connections: unknown[] };
  const link = lictoryConnection.strict().parse(result.connections[0]);
  expect(link).toMatchObject({
    health: "online",
    organizationId: remote.task.organizationId,
    organizationName: "Northwind",
    agents: [{ id: org.agentId, name: "Default", model: null, wait: null }],
    repositories: [{ listed: true, project: { id: org.project.id, managed: true } }],
  });
  expect((await api.request(path + "/" + id + "/disconnect", { method: "POST" })).status).toBe(200);
  expect((await jobs())[0]?.state).toBe("canceled");
});

test("a refused connection leaves nothing behind, in Shift or in Lictory", async () => {
  const other = await addOrganization(hub);
  const refused = (over: object, kind: string, by = other.owner) =>
    expect(link(by, [], over)).rejects.toMatchObject({ kind });
  remote.registered = false;
  remote.personal = true;
  await refused({}, "invalid");
  Object.assign(remote, { personal: false, old: true });
  await refused({}, "invalid");
  remote.old = false;
  await refused({ url: "http://example.test" }, "invalid");
  await refused({ token: "used" }, "invalid");
  // One connection for each organization there, or its sessions would have two homes.
  await refused({}, "conflict", org.owner);
  expect(remote.registered).toBe(false);
  expect(await listConnections(hub, other.owner)).toEqual([]);
});

test("a registration Shift could not keep is ended in Lictory, and so is a disconnected runner", async () => {
  await disconnect(hub, org.owner, id);
  expect(remote.revocations).toBe(1);
  const { token } = remote;
  const both = await Promise.allSettled([
    reconnect(hub, org.owner, id, token),
    reconnect(hub, org.owner, id, token),
  ]);
  expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const other = await addOrganization(hub);
  await expect(link(await addMember(hub, other.organizationId, "member"))).rejects.toMatchObject({
    kind: "forbidden",
  });
  // Dropped from the organization while Lictory answered.
  const demoted = await addMember(hub, other.organizationId, "admin");
  const revoked = remote.revocations;
  remote.onRegister = () => hub.db.delete(member).where(eq(member.userId, demoted.userId));
  await expect(link(demoted)).rejects.toMatchObject({ kind: "forbidden" });
  expect(remote.revocations).toBe(revoked + 1);
});

test("a Shift code host connection stays behind the git proxy and expires with the Lictory lease", async () => {
  const token = randomUUID();
  const sha = "a".repeat(40);
  const advertisement = `001e# service=git-upload-pack\n0000${sha} HEAD\0symref=HEAD:refs/heads/main\n${sha} refs/heads/main\n0000`;
  const git = createServer((req, res) => {
    const push = req.url === "/acme/payments.git/git-receive-pack";
    if (
      (!push && req.url !== "/acme/payments.git/info/refs?service=git-upload-pack") ||
      req.headers.authorization !==
        "Basic " + Buffer.from("x-access-token:" + token).toString("base64")
    ) {
      res.writeHead(401).end();
      return;
    }
    const type = push ? "git-receive-pack-result" : "git-upload-pack-advertisement";
    res
      .writeHead(200, { "content-type": "application/x-" + type })
      .end(push ? "0000" : advertisement);
  });
  git.listen(0, "127.0.0.1");
  await once(git, "listening");
  try {
    const addr = git.address();
    if (!addr || typeof addr === "string") throw Error();
    const baseUrl = "http://127.0.0.1:" + addr.port;
    const host = await saveConnection(hub, org.owner, {
      kind: "github",
      name: "Code",
      config: { baseUrl },
      secret: token,
    });
    const cloneUrl = baseUrl + "/acme/payments.git";
    remote.task.repository!.url = cloneUrl;
    await allow();
    await updateProject(hub, org.owner, org.project.id, {
      name: org.project.name,
      key: org.project.key,
      defaultAgentId: org.agentId,
      repository: {
        cloneUrl,
        fullName: "acme/payments",
        connectionId: host.id,
      },
    });
    await handOver(hub, org.owner, id, { projectId: org.project.id });
    const a = await start();
    const credential = async (purpose: "read" | "publish") => {
      const response = await app.request("/node/v1/attempts/" + a.attemptId + "/git-credential", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + machine.credential,
        },
        body: JSON.stringify({ leaseToken: a.leaseToken, purpose }),
      });
      return (await response.json()) as { username: string; password: string };
    };
    const { username, password } = await credential("read");
    expect(password).not.toContain(token);
    const request = () =>
      app.request(a.repository.cloneUrl + "/info/refs?service=git-upload-pack", {
        headers: {
          authorization: "Basic " + Buffer.from(username + ":" + password).toString("base64"),
        },
      });
    const response = await request();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(advertisement);
    const pusher = await credential("publish");
    const push = async (ref: string) => {
      const line = `${"0".repeat(40)} ${"1".repeat(40)} ${ref}\0report-status`;
      const size = (Buffer.byteLength(line) + 4).toString(16).padStart(4, "0");
      const { status } = await app.request(a.repository.cloneUrl + "/git-receive-pack", {
        method: "POST",
        headers: { authorization: `Basic ${btoa(`${pusher.username}:${pusher.password}`)}` },
        body: size + line + "0000",
      });
      return status;
    };
    expect(await push("refs/heads/main")).toBe(403);
    expect(await push(`refs/heads/${a.repository.branch}`)).toBe(200);
    await hub.db
      .update(lictorySession)
      .set({ expiresAt: sql`now()-interval '1 second'` })
      .where(eq(lictorySession.jobId, a.job.id));
    expect((await request()).status).toBe(401);
  } finally {
    git.close();
  }
});

test("a session Lictory hands out again goes on in the same job, and only its new use is counted", async () => {
  const first = await start();
  await speaker(first).say("message", { itemId: "m", text: "Halfway" });
  const usage = { inputTokens: 100, outputTokens: 10, cachedInputTokens: 0 };
  await speaker(first).end({ lastSeq: 1, outcome: "failed", error: "The tests fail.", usage });
  await tick();
  expect(remote.completions[0]).toMatchObject({
    outcome: "failed",
    error: "The tests fail.",
    usage: { inputTokens: 100 },
  });
  remote.task.prompt = "Fix the rounding, and mind the taxes";
  remote.queued = true;
  const second = await start();
  expect(second.job.id).toBe(first.job.id);
  expect(second.generation).toBe(first.generation + 1);
  expect(second.job.prompt).toContain("mind the taxes");
  expect(second.job.prompt).toContain("The tests fail.");
  await expect(
    readInputs(hub, machine.node, first.attemptId, first.leaseToken, 0),
  ).rejects.toMatchObject({ kind: "lease_lost" });
  await tick();
  expect(remote.events[0]?.seq).toBe(1);
  expect(await jobs()).toHaveLength(1);
  await speaker(second).end({ usage: { ...usage, inputTokens: 7 } });
  await tick();
  expect(remote.completions[1]).toMatchObject({
    outcome: "completed",
    usage: { inputTokens: 7, outputTokens: 10 },
  });
});

test("a complete turn ends the job once Lictory waits for no one", async () => {
  const a = await start();
  const agent = speaker(a);
  await agent.done();
  // The agent asked a person through Lictory's tools.
  remote.waitingOnAnswer = true;
  await tick();
  expect(phases().at(-1)).not.toBe("turn_ended");
  expect(phases()).toContain("awaiting_message");
  expect(await agent.inputs()).toEqual([]);
  await agent.release({ parked: true });
  expect((await jobs())[0]).toMatchObject({ state: "waiting", parkedAt: expect.any(Date) });
  await tick();
  expect(remote.held).toBe(true);
  expect((await jobs())[0]!.wait?.text).toContain("in Lictory");
  expect(remote.beats.at(-1)).toMatchObject({ maxSessions: 4 });
  expect(await claim(hub, machine.node)).toBeNull();

  remote.inputs = [
    {
      seq: 1,
      kind: "approval_answer",
      data: {
        requestId: "question:q1",
        decision: "answer",
        note: "Half up.",
        title: "Which rounding?",
        byName: "Ada",
      },
    },
  ];
  remote.waitingOnAnswer = false;
  const next = await start();
  expect(next.generation).toBe(2);
  expect(next.job.prompt).toContain("Ada answered your question “Which rounding?”: Half up.");
  await tick();
  expect(phases().at(-1)).toBe("working");
  await speaker(next).done();
  await tick();
  await tick();
  // Once, however often Lictory is asked.
  expect((await speaker(next).inputs()).map((i) => i.kind)).toEqual(["finish"]);
  await speaker(next).end({
    lastSeq: 1,
    pushed: { branch: a.repository.branch, headSha: sha, files: [] },
    publication: "updated",
  });
  await tick();
  expect(remote.completions).toMatchObject([{ outcome: "completed", headSha: sha }]);
});

test("a message that arrives after the last turn is heard before the job ends", async () => {
  const a = await start();
  await speaker(a).done();
  remote.inputs = [{ seq: 1, kind: "message", data: { authorName: "Ada", text: "And the docs" } }];
  await tick();
  await tick();
  expect((await speaker(a).inputs()).map((i) => i.kind)).toEqual(["message"]);
});

test("a parked job Lictory no longer waits for is published without its agent", async () => {
  const a = await start();
  const agent = speaker(a);
  await agent.done();
  await agent.release({ parked: true });
  await tick();
  const next = await claim(hub, machine.node);
  expect(next?.job.publishOnly).toBe(true);
});

test("an outage longer than 90 seconds is waited out, and Lictory shows why", async () => {
  const a = await start();
  await speaker(a).release({ cause: "provider", reason: "The model provider is down." });
  await backdate(a.job.id, 30);
  await tick();
  await tick();
  expect(remote.returned).toEqual([]);
  expect((await jobs())[0]?.state).toBe("queued");
  expect(remote.events.find((e) => e.data.phase === "held")?.data).toMatchObject({
    message: "The model provider is down.",
    until: expect.any(String),
  });
  const next = await start();
  expect(next.generation).toBe(2);
  await tick();
  expect(phases().at(-1)).toBe("working");
});

test("a dead pool gives the claim back, and the work goes on from where it was", async () => {
  const a = await start();
  await speaker(a).release({ cause: "node", reason: "The machine shuts down." });
  await hub.db
    .update(node)
    .set({ lastSeenAt: sql`now()-interval '10 minutes'` })
    .where(eq(node.id, machine.node.id));
  await backdate(a.job.id, 30);
  await tick();
  expect(remote.returned).toEqual([]);
  await hub.db
    .update(lictorySession)
    .set({ stuckSince: sql`now()-interval '6 minutes'` })
    .where(eq(lictorySession.jobId, a.job.id));
  await tick();
  expect(remote.returned).toMatchObject([
    { text: expect.stringContaining("machine"), until: null },
  ]);
  expect(remote.completions).toEqual([]);
  expect((await jobs())[0]?.state).toBe("canceled");
  // It is offered as waiting, so Lictory keeps it in its queue.
  await again();
  expect(remote.beats.at(-1)?.fleet.agents[0]?.wait?.text).toContain("machine");
  expect((await jobs())[0]?.state).toBe("canceled");
  await hub.db
    .update(node)
    .set({ lastSeenAt: sql`now()` })
    .where(eq(node.id, machine.node.id));
  const next = await start();
  expect(next.job.id).toBe(a.job.id);
  expect(next.generation).toBe(2);
});

test("a release Lictory did not hear is repeated", async () => {
  const a = await start();
  await speaker(a).release({ cause: "node", reason: "The machine shuts down." });
  await setProjectPaused(hub, org.owner, org.project.id, true);
  remote.lose = "release";
  await tick();
  expect((await jobs())[0]?.state).toBe("canceled");
  await tick();
  expect(remote.held).toBe(false);
  expect(remote.completions).toEqual([]);
});

test("the emergency stop hands Lictory's work back once it is saved", async () => {
  const a = await start();
  await emergencyStop(hub, org.owner);
  await tick();
  expect(remote.returned).toEqual([]);
  await speaker(a).release({});
  await tick();
  expect(remote.returned).toHaveLength(1);
  await again();
  expect(remote.returned.at(-1)?.text).toContain("is stopped");
  expect(remote.claims).toBeGreaterThan(1);
  expect(remote.held).toBe(false);
});

test("work a machine never took goes back to Lictory", async () => {
  await tick();
  const [row] = await jobs();
  await backdate(row!.id, 1);
  await tick();
  expect(remote.returned).toHaveLength(1);
  const a = await (async () => ((remote.queued = true), start()))();
  expect(a).toMatchObject({ generation: 1, job: { id: row!.id } });
  expect(a.job.prompt).not.toContain("attempt");
});

test("the list decides: a named repository has its project at once, a rule makes it later, and nothing else runs", async () => {
  await allow("https://git.example.test/acme/*", "git.example.test/acme/ledger");
  const project = async (name: string) =>
    (await listProjects(hub, org.owner)).find((p) => p.name === name);
  expect(await project("ledger")).toMatchObject({ managedBy: "lictory", visibility: "private" });
  remote.task.repository!.url = "https://git.example.test/other/ledger";
  await tick();
  expect(remote.returned[0]?.text).toContain("git.example.test/other/ledger");
  expect(await jobs()).toHaveLength(0);
  const waiting = remote.beats.at(-1)!.fleet.repositories;
  expect(waiting.map((r) => r.url)).toEqual([
    null,
    "git.example.test/acme/*",
    "git.example.test/acme/ledger",
    expect.stringContaining("/acme/"),
  ]);
  remote.task.repository!.url = "git@git.example.test:acme/pay-api.git";
  remote.auth = { username: "git", password: randomUUID(), expiresAt: null };
  remote.unreadable = true;
  await again();
  expect(remote.returned).toHaveLength(2);
  remote.unreadable = false;
  remote.task.repository!.url = "https://git.example.test/acme/pay-api";
  remote.queued = true;
  await start();
  expect(await project("pay-api")).toMatchObject({ key: "PA", managedBy: "lictory" });
  expect((await shown()).repositories).toMatchObject([
    { address: "git.example.test/acme/*", listed: true, project: null },
    { listed: true, project: { name: "ledger" } },
    { address: "git.example.test/acme/pay-api", listed: false, project: { name: "pay-api" } },
    { listed: false, project: { name: "Payments" } },
  ]);
  // A credential that never expires is asked for again within the hour.
  const [bound] = await hub.db
    .select()
    .from(lictorySession)
    .where(eq(lictorySession.connectionId, id));
  expect(bound!.gitExpiresAt!.getTime()).toBeLessThanOrEqual(Date.now() + 3600_000);
});

test("a repository taken off the list stops at once, is saved and is Shift's own again", async () => {
  const a = await start();
  await allow();
  await tick();
  expect((await jobs())[0]?.state).toBe("canceled");
  expect(remote.returned).toEqual([]);
  await speaker(a).release({});
  await tick();
  expect(remote.returned).toMatchObject([{ text: expect.stringContaining("no more work") }]);
  await tick();
  expect((await listProjects(hub, org.owner))[0]?.managedBy).toBe("shift");
  // Naming it again does not take over what is Shift's own.
  await allow("git.example.test/acme/payments");
  expect((await shown()).repositories).toMatchObject([
    { project: { managed: false, busy: false } },
  ]);
  await again();
  expect(remote.returned[1]?.text).toContain("Hand it over");
  expect(await listProjects(hub, org.owner)).toHaveLength(1);
  // Only an idle one can be handed over, so only that is offered.
  const own = { projectId: org.project.id, title: "Totals", task: "Round them" };
  await startJob(hub, org.owner, own);
  expect((await shown()).repositories).toMatchObject([{ project: { busy: true } }]);
  await expect(handOver(hub, org.owner, id, own)).rejects.toMatchObject({ kind: "conflict" });
});

test("Shift's own access is for a repository an administrator named, never for all a rule lets in", async () => {
  await saveConnection(hub, org.owner, {
    kind: "github",
    name: "Code",
    config: { baseUrl: "https://git.example.test" },
    secret: randomUUID(),
  });
  await allow("git.example.test/acme/*");
  remote.task.repository!.url = "https://git.example.test/acme/secret";
  await tick();
  expect(remote.returned[0]?.text).toContain("Name it");
  expect(await jobs()).toHaveLength(0);
  await allow("git.example.test/acme/*", "git.example.test/acme/secret");
  await again();
  expect(await jobs()).toHaveLength(1);
});

test("the agent Lictory names runs, or none", async () => {
  remote.task.agent.fleetAgentId = "prf_gone";
  await tick();
  expect(await jobs()).toHaveLength(0);
  const [mine] = await hub.db.select().from(agent).where(eq(agent.id, org.agentId));
  // The same coding tool and model, and first by name.
  const other = { ...mine!, id: newId("prof"), name: "A twin" };
  await hub.db.insert(agent).values(other);
  await again();
  expect(await jobs()).toHaveLength(0);
  remote.task.agent.fleetAgentId = other.id;
  await again();
  expect(await jobs()).toMatchObject([{ agentId: other.id }]);
});

test("after an emergency stop each project works again once it is resumed", async () => {
  await allow("git.example.test/acme/payments", "git.example.test/acme/ledger");
  await emergencyStop(hub, org.owner);
  await tick();
  const waits = () =>
    Object.fromEntries(
      remote.beats
        .at(-1)!
        .fleet.repositories.map((r) => [r.url, r.waits[org.agentId]?.text ?? null]),
    );
  expect(waits()["git.example.test/acme/payments"]).toContain("is stopped");
  await setProjectPaused(hub, org.owner, org.project.id, false);
  await tick();
  expect(waits()).toMatchObject({
    "git.example.test/acme/payments": null,
    "git.example.test/acme/ledger": expect.stringContaining("ledger is stopped"),
  });
  await again();
  expect((await jobs())[0]?.state).toBe("queued");
});

test("a heartbeat fits Lictory however much there is to say, what it offers before the reasons", async () => {
  const [mine] = await hub.db.select().from(agent).where(eq(agent.id, org.agentId));
  await hub.db
    .insert(agent)
    .values(
      Array.from({ length: 60 }, (_, i) => ({ ...mine!, id: newId("prof"), name: `A ${i}` })),
    );
  const long = Array.from({ length: 60 }, (_, i) => `git.example.test/${"team/".repeat(50)}r${i}`);
  const [own] = await hub.db.select().from(project).where(eq(project.id, org.project.id));
  await hub.db.insert(project).values(
    long.map((key, i) => ({
      ...own!,
      id: newId("proj"),
      key: `LONG${i}`,
      cloneUrl: `https://${key}.git`,
      lictoryConnectionId: null,
    })),
  );
  await allow("git.example.test/acme/payments", ...long);
  await tick();
  expect(await shown()).toMatchObject({ health: "online", problem: null });
  const { agents, repositories } = remote.beats.at(-1)!.fleet;
  expect(agents).toHaveLength(61);
  expect(repositories.map((r) => r.url)).toEqual([null, "git.example.test/acme/payments", ...long]);
  expect(Object.keys(repositories[2]!.waits)).toHaveLength(61);
  expect(repositories.at(-1)!.waits).toEqual({});
});

test("Shift says who asked in Lictory, and lets that name allow nothing", async () => {
  const a = await start();
  const seen = await readJob(hub, org.owner, a.job.id);
  const key = `lictory:${remote.task.requestedBy.id}`;
  expect(seen.requestedBy).toEqual({ id: key, name: "Alex" });
  await speaker(a).end({
    usage: { inputTokens: 40, outputTokens: 20, cachedInputTokens: 10 },
  });
  const used = await readUsage(hub, org.owner, { group: "person" });
  expect(used.groups).toMatchObject([{ key, label: "Alex", inputTokens: 40 }]);
  expect((await jobs())[0]).toMatchObject({ requestedBy: null, runBy: null });
});

test("long polls bring work and words at once, with no rounds while nothing happens", async () => {
  remote.queued = false;
  const links = lictoryServers(hub);
  await links.run();
  try {
    await vi.waitFor(() => expect(remote.claims).toBe(1), { timeout: 5000 });
    // It comes while a round is busy with something else, and is not lost.
    remote.onBeat = async () => {
      remote.onBeat = async () => {};
      remote.queued = true;
      await new Promise((resolve) => setTimeout(resolve, 500));
    };
    await allow("git.example.test/acme/payments");
    await vi.waitFor(async () => expect(await jobs()).toHaveLength(1), { timeout: 5000 });
    const work = await claim(hub, machine.node);
    await started(hub, machine.node, work!.attemptId, {
      leaseToken: work!.leaseToken,
      baseSha: sha,
    });
    // It settles: what it wrote itself does not keep it busy.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const before = remote.beats.length;
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(remote.beats.length).toBe(before);
    remote.inputs = [{ seq: 1, kind: "message", data: { authorName: "Ada", text: "And taxes" } }];
    await vi.waitFor(
      async () => expect(await speaker(work!).inputs()).toMatchObject([{ text: "And taxes" }]),
      { timeout: 3000 },
    );
  } finally {
    await links.stop();
  }
}, 30_000);

const credentialOf = async (attemptId: string, leaseToken: string, purpose: "read" | "publish") => {
  const response = await app.request("/node/v1/attempts/" + attemptId + "/git-credential", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + machine.credential,
    },
    body: JSON.stringify({ leaseToken, purpose }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, string> };
};

test("a session without a repository works in an empty one, and pushes nothing", async () => {
  remote.task.repository = null;
  const a = await start();
  expect(a.job).toMatchObject({ readOnly: true, awaitsVerdict: true });
  const { body } = await credentialOf(a.attemptId, a.leaseToken, "read");
  const authorization = "Basic " + btoa(`${body.username}:${body.password}`);
  const refs = await app.request(a.repository.cloneUrl + "/info/refs?service=git-upload-pack", {
    headers: { authorization },
  });
  expect(await refs.text()).toContain("refs/heads/main");
  expect((await credentialOf(a.attemptId, a.leaseToken, "publish")).status).not.toBe(200);
  await expect(
    speaker(a).end({ pushed: { branch: a.repository.branch, headSha: sha, files: [] } }),
  ).rejects.toMatchObject({ kind: "invalid" });
  await speaker(a).end();
  await tick();
  expect(remote.completions[0]).toMatchObject({ outcome: "completed" });
  expect(remote.completions[0]).not.toHaveProperty("branch");
  // It is no repository, so nobody is shown one.
  expect((await shown()).repositories).toHaveLength(1);
});

test("a review session reads: it gets the branch and never publishes", async () => {
  remote.task.readOnly = true;
  const a = await start();
  expect(a.job.readOnly).toBe(true);
  expect((await credentialOf(a.attemptId, a.leaseToken, "read")).status).toBe(200);
  expect((await credentialOf(a.attemptId, a.leaseToken, "publish")).status).not.toBe(200);
});

test("the agent reaches Lictory's tools through the hub, with a key for its attempt alone", async () => {
  const a = await start();
  const tools = a.environment.mcpServers.lictory!;
  const key = a.environment.secrets.find((s) => s.name === "LICTORY_TOOLS_KEY")!;
  expect(key.scope).toBe("agent");
  expect(JSON.stringify(a)).not.toContain(remote.task.lictory.token);
  const call = (path = new URL("url" in tools ? tools.url : "").pathname, bearer = key.value) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    });
  const answer = await call();
  expect(answer.status).toBe(200);
  expect(answer.headers.get("set-cookie")).toBeNull();
  expect(remote.tools).toEqual([
    {
      token: remote.task.lictory.token,
      method: "POST",
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    },
  ]);
  expect((await call(undefined, "shiftlictory_" + "0".repeat(64))).status).toBe(401);
  const other = await addOrganization(hub);
  const path = `/api/v1/lictory/mcp/${other.organizationId}/${a.attemptId}`;
  expect((await call(path)).status).toBe(401);
  await hub.db
    .update(lictorySession)
    .set({ expiresAt: sql`now()-interval '1 second'` })
    .where(eq(lictorySession.jobId, a.job.id));
  expect((await call()).status).toBe(401);
  expect(remote.tools).toHaveLength(1);
});

test("withdrawn requests close in Lictory, and an answer that got lost is asked for again", async () => {
  const a = await start();
  const agent = speaker(a);
  await agent.say("request", request(1).data);
  await agent.say("request", { ...request(2).data, requestId: "req2" });
  await tick();
  expect(remote.jobUrl).toBe(a.job.url);
  const [first, second] = remote.events
    .filter((e) => e.type === "approval_request")
    .map((e) => String(e.data.requestId));
  await agent.say("request_withdrawn", { requestId: "req1" });
  remote.inputs = [
    {
      seq: 1,
      kind: "approval_answer",
      data: { requestId: second, decision: "approve", byName: "Ada" },
    },
  ];
  await tick();
  expect(remote.events.find((e) => e.data.phase === "request_closed")?.data).toEqual({
    phase: "request_closed",
    requestId: first,
    outcome: "withdrawn",
  });
  const [answer] = await agent.inputs();
  await agent.say("undelivered", { input: answer!.seq, message: "The agent was away." });
  await tick();
  const asked = remote.events.filter((e) => e.type === "approval_request");
  expect(asked).toHaveLength(3);
  const again = String(asked[2]!.data.requestId);
  expect(again).not.toBe(second);
  remote.inputs.push({
    seq: 2,
    kind: "approval_answer",
    data: { requestId: again, decision: "deny", byName: "Ada" },
  });
  await tick();
  expect((await agent.inputs()).at(-1)).toMatchObject({ kind: "answer", decision: "deny" });
});

test("nobody is asked to allow an action they could only see shortened", async () => {
  const a = await start();
  const agent = speaker(a);
  await agent.say("request", { ...request(1).data, action: { command: "x".repeat(13_000) } });
  await tick();
  expect(remote.events.some((e) => e.type === "approval_request")).toBe(false);
  expect(await agent.inputs()).toMatchObject([{ kind: "answer", decision: "deny" }]);
});

test("a branch that could not be pushed is no success, and a retry pushes what was kept", async () => {
  const a = await start();
  await speaker(a).end({ publication: "kept", held: "The branch is protected." });
  await tick();
  expect(remote.completions[0]).toMatchObject({
    outcome: "failed",
    error: "The branch is protected.",
  });
  await again();
  expect((await claim(hub, machine.node))?.job.publishOnly).toBe(true);
});
