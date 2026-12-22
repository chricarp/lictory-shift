import { createServer } from "node:http";
import { once } from "node:events";
import { saveConnection } from "../domain/connections.ts";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, test } from "vitest";
import { attempt, connection, job, lictorySession, outbox, profile } from "../db/schema.ts";
import { write } from "../domain/core.ts";
import { answerRequest, startJob } from "../domain/jobs.ts";
import { appendEvents, claim, finished, heartbeat, readInputs, started } from "../domain/leases.ts";
import { recoverLost } from "../domain/recovery.ts";
import { lictoryConnection } from "@lictory/shift-contracts/lictory";
import { lictory } from "../routes/lictory.ts";
import { router, failed } from "../routes/kit.ts";
import { createProject, updateProject } from "../domain/projects.ts";
import { addMember, addNode, addOrganization, openWorld } from "../test/world.ts";
import { disconnect, enroll, listConnections, mapProject } from "./connections.ts";
import { runConnection } from "./effects.ts";
import { server } from "./fake.ts";

const { hub, app } = await openWorld({ SHIFT_URL: "https://shift.example.test" });
let remote: Awaited<ReturnType<typeof server>>;
let org: Awaited<ReturnType<typeof addOrganization>>;
let machine: Awaited<ReturnType<typeof addNode>>;
let id: string;
const sha = "a".repeat(40);
const tick = () => runConnection(hub, org.organizationId, id);
const jobs = () => hub.db.select().from(job).where(eq(job.organizationId, org.organizationId));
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
  ({ id } = await enroll(hub, org.owner, { url: remote.url, token: remote.token }));
});
afterEach(() => {
  remote.close();
  expect(remote.invalid).toEqual([]);
});

test("one runner under contention, one job after lost start and duplicate claim, one completion after lost acknowledgements", async () => {
  remote.lose = "start";
  await Promise.all([tick(), tick()]);
  expect(remote.claims).toBe(1);
  expect(await jobs()).toHaveLength(0);
  const a = await start();
  expect(a.job.prompt).toContain(remote.task.agent.instructions);
  expect(JSON.stringify(a)).not.toContain(remote.task.lictory.token);
  expect(remote.beats[0]).toMatchObject({ maxSessions: 4, harnesses: [{ id: "claude-code" }] });
  remote.queued = true;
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
  await tick();
  expect(remote.completions).toHaveLength(1);
  expect(remote.completions[0]).toMatchObject({
    branch: remote.task.repository.branch,
    outcome: "completed",
    lastSeq: remote.events.length,
    usage: { inputTokens: 40, outputTokens: 20 },
  });
  expect(remote.completions[0]?.summary).toContain(sha);
  expect(remote.events.map((e) => e.seq)).toEqual(remote.events.map((_, i) => i + 1));
  const effects = await hub.db
    .select()
    .from(outbox)
    .where(eq(outbox.organizationId, org.organizationId));
  expect(effects.map((e) => e.kind)).not.toContain("change.publish");
  expect(effects.map((e) => e.kind)).toContain("lictory.pushed");
});

test("the inbox sorts, deduplicates and serializes answers against Shift", async () => {
  const a = await start();
  await appendEvents(hub, machine.node, a.attemptId, {
    leaseToken: a.leaseToken,
    events: [request(1), request(2)],
  });
  await tick();
  const asks = remote.events.filter((e) => e.type === "approval_request");
  expect(asks).toHaveLength(2);
  const [first, second] = asks.map((e) => String(e.data.requestId));
  await answerRequest(hub, org.owner, first!, { decision: "deny" });
  remote.inputs = [
    {
      seq: 2,
      kind: "approval_answer",
      data: { requestId: second, decision: "approve", byName: "Ada" },
    },
    { seq: 1, kind: "approval_answer", data: { requestId: first, decision: "approve" } },
    { seq: 3, kind: "message", data: { authorName: "Ada", text: "Check taxes" } },
    { seq: 3, kind: "message", data: { authorName: "Ada", text: "Check taxes" } },
    { seq: 4, kind: "interrupt", data: {} },
  ];
  await tick();
  await tick();
  await expect(answerRequest(hub, org.owner, second!, { decision: "deny" })).rejects.toMatchObject({
    kind: "conflict",
  });
  const inputs = await readInputs(hub, machine.node, a.attemptId, a.leaseToken, 0);
  expect(inputs.inputs).toMatchObject([
    { kind: "answer", decision: "deny" },
    { kind: "answer", decision: "approve" },
    { kind: "message", text: "Check taxes" },
    { kind: "interrupt" },
  ]);
  expect(remote.events.some((e) => e.type === "error")).toBe(true);
  remote.inputs.push({ seq: 5, kind: "cancel", data: {} });
  await tick();
  expect((await jobs())[0]?.state).toBe("canceled");
  expect(remote.completions[0]?.outcome).toBe("failed");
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
  await expect(enroll(hub, org.owner, { id, token: remote.token })).rejects.toMatchObject({
    kind: "invalid",
  });
  remote.task.organizationId = orgId;
  await enroll(hub, org.owner, { id, token: remote.token });
  expect((await listConnections(hub, org.owner))[0]?.mappings).toHaveLength(1);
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
  await expect(mapProject(hub, org.owner, id, other.project.id, true)).rejects.toMatchObject({
    kind: "not_found",
  });
  await expect(mapProject(hub, member, id, org.project.id, true)).rejects.toMatchObject({
    kind: "forbidden",
  });
  await expect(listConnections(hub, member)).rejects.toMatchObject({ kind: "forbidden" });
  expect(await listConnections(hub, other.owner)).toEqual([]);
  expect(JSON.stringify(await listConnections(hub, org.owner))).not.toContain(remote.token);
});

test("ambiguous projects require a mapping, unavailable models fail closed", async () => {
  await createProject(hub, org.owner, {
    name: "Other",
    key: "OT",
    repository: {
      connectionId: null,
      cloneUrl: org.project.cloneUrl,
      fullName: org.project.repository,
    },
  });
  await tick();
  expect((await jobs()).length).toBe(0);
  expect(remote.completions[0]?.outcome).toBe("failed");
  await mapProject(hub, org.owner, id, org.project.id, true);
  remote.task.attempt++;
  remote.task.agent.model = "unavailable";
  remote.held = remote.queued = true;
  await tick();
  expect(remote.completions[1]?.outcome).toBe("failed");
  expect(await jobs()).toHaveLength(0);
  await mapProject(hub, org.owner, id, org.project.id, false);
  expect((await listConnections(hub, org.owner))[0]?.mappings).toEqual([]);
});

test("no available node means no harnesses and no claim", async () => {
  const other = await addOrganization(hub);
  const fake = await server();
  try {
    const registration = await enroll(hub, other.owner, { url: fake.url, token: fake.token });
    await runConnection(hub, other.organizationId, registration.id);
    expect(fake.claims).toBe(0);
    expect(fake.beats[0]?.harnesses).toEqual([]);
  } finally {
    fake.close();
  }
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
  remote.inputs.push({
    seq: 1,
    kind: "approval_answer",
    data: { requestId: ask.data.requestId, decision: "approve" },
  });
  await tick();
  expect((await readInputs(hub, machine.node, a.attemptId, a.leaseToken, 0)).inputs).toMatchObject([
    { decision: "answer", text: "Main" },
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

test("a connection says which organization it serves, when that server tells", async () => {
  expect((await listConnections(hub, org.owner))[0]?.organizationName).toBeNull();
  const other = await addOrganization(hub);
  remote.organizationName = "Northwind";
  await enroll(hub, other.owner, { url: remote.url, token: remote.token });
  expect((await listConnections(hub, other.owner))[0]?.organizationName).toBe("Northwind");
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

test("an assignment lost before receipt starts only on Lictory's next attempt", async () => {
  remote.lose = "claim";
  await tick();
  expect(await jobs()).toHaveLength(0);
  remote.task.attempt++;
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
  await runConnection(hub, org.organizationId, id, true);
  const path = "/api/v1/lictory/connections";
  const response = await api.request(path);
  expect(response.status).toBe(200);
  const result = (await response.json()) as { connections: unknown[] };
  const link = lictoryConnection.strict().parse(result.connections[0]);
  expect(link).toMatchObject({
    health: "online",
    organizationId: remote.task.organizationId,
    personal: false,
  });
  expect(link.mappings).toHaveLength(1);
  expect((await api.request(path + "/" + id + "/disconnect", { method: "POST" })).status).toBe(200);
  expect((await jobs())[0]?.state).toBe("canceled");
});

test("registration rejects personal runners, reused tokens and insecure addresses", async () => {
  const other = await addOrganization(hub);
  const token = remote.token;
  remote.personal = true;
  await expect(enroll(hub, other.owner, { url: remote.url, token })).rejects.toMatchObject({
    kind: "invalid",
  });
  await expect(enroll(hub, other.owner, { url: remote.url, token })).rejects.toMatchObject({
    kind: "unavailable",
  });
  await expect(
    enroll(hub, other.owner, { url: "http://example.test", token }),
  ).rejects.toMatchObject({ kind: "invalid" });
  expect(await listConnections(hub, other.owner)).toEqual([]);
});

test("a Shift code host connection stays behind the git proxy and expires with the Lictory lease", async () => {
  const token = randomUUID();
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
    res.writeHead(200, { "content-type": "application/x-" + type }).end("0000");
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
    remote.task.repository.url = baseUrl + "/acme/payments.git";
    await updateProject(hub, org.owner, org.project.id, {
      name: org.project.name,
      key: org.project.key,
      defaultProfileId: org.profileId,
      repository: {
        cloneUrl: remote.task.repository.url,
        fullName: "acme/payments",
        connectionId: host.id,
      },
    });
    await mapProject(hub, org.owner, id, org.project.id, true);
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
    expect(await response.text()).toBe("0000");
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

test("an unbounded upstream credential never reaches an attempt", async () => {
  remote.auth = { username: "git", password: randomUUID(), expiresAt: null };
  await tick();
  expect(remote.completions[0]?.outcome).toBe("failed");
  expect(await jobs()).toHaveLength(0);
});

test("a replacement session attempt reuses the fenced job and starts a fresh event cursor", async () => {
  const first = await start();
  await tick();
  remote.held = false;
  await tick();
  remote.task.attempt++;
  remote.queued = remote.held = true;
  remote.events = [];
  const second = await start();
  expect(second.job.id).toBe(first.job.id);
  expect(second.generation).toBe(first.generation + 1);
  await expect(
    readInputs(hub, machine.node, first.attemptId, first.leaseToken, 0),
  ).rejects.toMatchObject({ kind: "lease_lost" });
  await tick();
  expect(remote.events[0]?.seq).toBe(1);
  expect(await jobs()).toHaveLength(1);
});

test("Shift negotiates Copilot, withdraws a local answer and replays a lost completion receipt", async () => {
  remote.task.agent.harness = "copilot";
  await hub.db.update(profile).set({ harness: "copilot" }).where(eq(profile.id, org.profileId));
  machine = await addNode(hub, org.owner, org.poolId, {
    harnesses: [{ id: "copilot", version: "1" }],
  });
  await tick();
  expect(remote.beats.at(-1)?.harnesses).toEqual([]);
  remote.enhanced = true;
  await tick();
  expect(remote.claims).toBe(0);
  const a = await start();
  expect(remote.beats.at(-1)?.harnesses).toEqual([{ id: "copilot", version: "1" }]);
  const { attemptId, leaseToken } = a;
  await appendEvents(hub, machine.node, attemptId, { leaseToken, events: [request(1)] });
  await tick();
  expect(remote.jobUrl).toBe(a.job.url);
  const requestId = String(
    remote.events.find((e) => e.type === "approval_request")!.data.requestId,
  );
  await answerRequest(hub, org.owner, requestId, { decision: "deny" });
  await tick();
  expect(remote.events.find((e) => e.data.phase === "request_closed")?.data.requestId).toBe(
    requestId,
  );
  await appendEvents(hub, machine.node, attemptId, {
    leaseToken,
    events: [
      request(2),
      {
        seq: 3,
        type: "request_withdrawn",
        at: new Date().toISOString(),
        data: { requestId: "req2" },
      },
    ],
  });
  await tick();
  expect(remote.events.filter((e) => e.data.phase === "request_closed")).toHaveLength(2);
  remote.lose = "complete";
  await finished(hub, machine.node, attemptId, {
    leaseToken,
    lastSeq: 3,
    outcome: "completed",
    error: null,
    summary: "Ready",
    pushed: { branch: a.repository.branch, headSha: sha, files: [] },
    usage: null,
  });
  await tick();
  expect(remote.completions).toHaveLength(1);
  expect(remote.completions[0]).toMatchObject({ headSha: sha, summary: "Ready" });
  expect(remote.replays).toBe(1);
});
