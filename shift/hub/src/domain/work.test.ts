import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { NODE_API, type Assignment } from "@lictory/shift-contracts/node-protocol";
import type { DiffFile, Publication } from "@lictory/shift-contracts/work";
import { eq } from "drizzle-orm";
import { beforeEach, expect, onTestFinished, test } from "vitest";
import { breaker, change, job, jobChange, jobWork, project } from "../db/schema.ts";
import { gitTicket, proxyGit } from "../hosts/git.ts";
import { addNode, addOrganization, openWorld } from "../test/world.ts";
import { locked, readiness } from "./changes.ts";
import { putProjectSecret } from "./environment.ts";
import { attention, dismissJob } from "./attention.ts";
import { saveConnection } from "./connections.ts";
import { write, type Hub } from "./core.ts";
import { messageJob, renameJob, startJob } from "./jobs.ts";
import { claim } from "./leases.ts";
import { readJob } from "./views.ts";
import { publishJob, readDiff, readPatch } from "./work.ts";

const { hub, app } = await openWorld();
const [A, B, C] = ["a", "b", "c"].map((c) => c.repeat(40)) as [string, string, string];
let org: Awaited<ReturnType<typeof addOrganization>>;
let on: Awaited<ReturnType<typeof addNode>>;
beforeEach(async () => {
  org = await addOrganization(hub);
  on = await addNode(hub, org.owner, org.poolId);
});

const call = async (a: Assignment, path: string, data: Buffer | object) => {
  const raw = Buffer.isBuffer(data);
  const res = await app.request(`${NODE_API}/attempts/${a.attemptId}/${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${on.credential}`,
      "content-type": raw ? "application/octet-stream" : "application/json",
    },
    body: raw
      ? new Uint8Array(data)
      : JSON.stringify({ leaseToken: a.leaseToken, ...(data as object) }),
  });
  return { status: res.status, body: Buffer.from(await res.arrayBuffer()) };
};
const keep = (a: Assignment, head: string, bundle: string) =>
  call(
    a,
    "work",
    Buffer.from(`${JSON.stringify({ leaseToken: a.leaseToken, base: C, head })}\n${bundle}`),
  );
const start = () =>
  startJob(hub, org.owner, { projectId: org.project.id, title: "Pay", task: "Do it." });
async function take(branchSha: string | null = null) {
  await hub.db
    .update(job)
    .set({ notBefore: null })
    .where(eq(job.organizationId, org.organizationId));
  const given = (await claim(hub, on.node))!;
  expect((await call(given, "start", { baseSha: C, branchSha })).status).toBe(200);
  return given;
}
async function finish(
  a: Assignment,
  publication: Publication,
  over: {
    head?: string;
    files?: string[];
    pushed?: null;
    held?: string;
    lastSeq?: number;
    title?: string;
  } = {},
) {
  const { head = A, files = ["one.txt"], pushed, held = null, lastSeq = 0, title } = over;
  const { status } = await call(a, "finish", {
    outcome: "completed",
    summary: "Done.",
    title,
    error: null,
    publication,
    headSha: head,
    held,
    pushed: pushed === null ? null : { branch: a.repository.branch, headSha: head, files },
    lastSeq,
    usage: null,
  });
  expect(status).toBe(200);
}
/** The host shows the pull request, and all is well with it. */
const observed = (id: string, headSha = A) =>
  hub.db
    .update(change)
    .set({ state: "open", number: 1, observedAt: new Date(), headSha })
    .where(eq(change.jobId, id));
const gate = (id: string) =>
  write(hub, org.organizationId, async (w) => readiness(w, await locked(w, id)));
const view = (id: string) => readJob(hub, org.owner, id);

test("a follow-up that takes the change back leaves nothing to merge", async () => {
  const { job: row } = await start();
  await finish(await take(), "updated");
  await observed(row.id);
  const before = (await gate(row.id)).blockers;
  await messageJob(hub, org.owner, row.id, "Take it back.");
  await finish(await take(A), "emptied", { head: B, files: [] });
  // Whatever the host still says about the old commit or the new one.
  for (const head of [A, B]) {
    await observed(row.id, head);
    const now = await gate(row.id);
    expect(now.blockers.length).toBeGreaterThan(before.length);
    expect(now.automaticBlockers.length).toBeGreaterThan(before.length);
  }
  expect((await view(row.id)).attempts.at(-1)).toMatchObject({
    publication: "emptied",
    startSha: A,
    headSha: B,
  });
  // New work makes it a change again.
  await messageJob(hub, org.owner, row.id, "Do it after all.");
  await finish(await take(), "updated");
  await observed(row.id);
  expect((await gate(row.id)).blockers).toEqual(before);
});

test("a change to what setup runs waits for a person only where setup has secrets of its own", async () => {
  await hub.db
    .update(project)
    .set({ setupCommand: "./scripts/prepare.sh" })
    .where(eq(project.id, org.project.id));
  const { job: row } = await start();
  const paths = ["one.txt", "scripts/prepare.sh"];
  const given = await take();
  await finish(given, "updated", { files: paths });
  await observed(row.id);
  const files = paths.map((path) => ({ path }) as DiffFile);
  await hub.db
    .insert(jobChange)
    .values({
      organizationId: org.organizationId,
      jobId: row.id,
      attemptId: given.attemptId,
      base: C,
      head: A,
      files,
      truncated: false,
    })
    .onConflictDoUpdate({ target: jobChange.jobId, set: { files } });
  const seen = async () => [
    (await gate(row.id)).automaticBlockers.some((b) => b.includes("prepare.sh")),
    (await readDiff(hub, org.owner, row.id)).protected,
  ];
  const secret = (scope: "agent" | "setup") =>
    putProjectSecret(hub, org.owner, org.project.id, "TOKEN", { value: "0123456789", scope });
  expect(await seen()).toEqual([false, []]);
  await secret("agent");
  expect(await seen()).toEqual([false, []]);
  await secret("setup");
  expect(await seen()).toEqual([true, ["scripts/prepare.sh"]]);
  expect((await gate(row.id)).blockers.join()).not.toContain("prepare.sh");
});

test("the agent's checks stay with the commit: after a question, and after the merge", async () => {
  const { job: row } = await start();
  const checked = async (a: Assignment, command: string, exitCode: number) => {
    const data = { itemId: command, command, exitCode, status: exitCode ? "failed" : "completed" };
    const events = [{ seq: 1, at: new Date().toISOString(), type: "command", data }];
    expect((await call(a, "events", { events })).status).toBe(200);
  };
  const runs = async () => (await view(row.id)).change.agentRuns?.map((r) => [r.command, r.result]);
  const first = await take();
  await checked(first, "npm test", 0);
  await finish(first, "updated", { lastSeq: 1 });
  await observed(row.id);
  expect(await runs()).toEqual([["npm test", "passed"]]);
  await messageJob(hub, org.owner, row.id, "Why this way?");
  await finish(await take(A), "unchanged");
  expect((await view(row.id)).reason).toBe("No changes");
  expect(await runs()).toEqual([["npm test", "passed"]]);
  await hub.db.update(change).set({ state: "merged" }).where(eq(change.jobId, row.id));
  expect(await runs()).toEqual([["npm test", "passed"]]);
  // They say nothing about a commit they did not end on.
  await observed(row.id);
  await messageJob(hub, org.owner, row.id, "Shorter.");
  const third = await take(A);
  await checked(third, "npm run lint", 1);
  const edit = { files: [{ path: "a.ts", kind: "modify" }], diff: "+a" };
  const events = [{ seq: 2, at: new Date().toISOString(), type: "file_change", data: edit }];
  expect((await call(third, "events", { events })).status).toBe(200);
  await finish(third, "updated", { head: B, lastSeq: 2 });
  await observed(row.id, B);
  expect(await runs()).toEqual([["npm run lint", "failed"]]);
  expect((await view(row.id)).change.agentRuns).toMatchObject([{ beforeLastEdit: true }]);
});

test("the agent names a job once, and a person's name stays", async () => {
  const task =
    "We have a problem in the way that statements are rounded for customers in several countries.";
  const create = () => startJob(hub, org.owner, { projectId: org.project.id, task });
  const named = async (id: string) => (await view(id)).title;
  const { job: first } = await create();
  expect(await named(first.id)).toMatch(/^We have a problem .{20,60}…$/);
  let given = await take();
  expect(given.job).toMatchObject({ named: false, prompt: expect.stringContaining('"Title: ') });
  await finish(given, "updated", { title: "Round every line" });
  expect(await named(first.id)).toBe("Round every line");
  await observed(first.id);
  await messageJob(hub, org.owner, first.id, "Shorter.");
  given = await take(A);
  expect(given.job.prompt).not.toContain('"Title: ');
  await finish(given, "updated", { head: B, title: "Make it shorter" });
  expect(await named(first.id)).toBe("Round every line");
  await renameJob(hub, org.owner, first.id, "Statements round per line");
  expect(await named(first.id)).toBe("Statements round per line");

  const { job: second } = await create();
  given = await take();
  await renameJob(hub, org.owner, second.id, "Mine");
  await finish(given, "updated", { title: "The agent's" });
  expect(await named(second.id)).toBe("Mine");
  const { job: third } = await start();
  await finish(await take(), "updated", { title: "The agent's" });
  expect(await named(third.id)).toBe("Pay");
});

test("work the host refuses is kept, and published later without a model or a budget", async () => {
  const { job: row } = await start();
  const first = await take();
  expect(first.repository).toMatchObject({ resumeRef: null, resumeSha: null });
  expect(first.job.trailers).toEqual([
    "Shift-Job: PAY-1",
    "Shift-Requested-By: Olivia Owner",
    "Shift-Agent: Default",
  ]);
  expect((await keep(first, A, "bundle \0 one")).status).toBe(200);
  await finish(first, "kept", { pushed: null, held: "Access denied." });
  const kept = await view(row.id);
  expect(kept).toMatchObject({ state: "completed", change: { problem: "Access denied." } });
  expect(kept.steps).toContain("publish");

  await publishJob(hub, org.owner, row.id);
  const second = await take();
  expect(second).toMatchObject({
    job: { publishOnly: true },
    repository: { resumeRef: null, resumeSha: A },
    profile: { gateway: null, environment: {} },
  });
  const read = await call(second, "work/read", {});
  expect(read.body.toString()).toBe("bundle \0 one");
  await finish(second, "updated");
  expect(await hub.db.select().from(jobWork).where(eq(jobWork.jobId, row.id))).toEqual([]);
  expect((await view(row.id)).steps).not.toContain("publish");
  await expect(publishJob(hub, org.owner, row.id)).rejects.toMatchObject({ kind: "conflict" });
});

test("without a right to push a job ends with a patch, and publishes once a code host is there", async () => {
  const outside: Hub = { ...hub, config: { ...hub.config, SHIFT_LOCAL_REPOSITORIES: false } };
  const { job: row } = await start();
  const seen = () => readJob(outside, org.owner, row.id);
  const waits = async () => (await attention(outside, org.owner, {})).items;
  const given = (await claim(outside, on.node))!;
  expect(given.repository.patchOnly).toBe(true);
  expect((await call(given, "start", { baseSha: C, branchSha: null })).status).toBe(200);
  await finish(given, "kept");
  expect(await seen()).toMatchObject({
    state: "completed",
    settled: false,
    change: { state: "pushed", headSha: A, publishedHeadSha: null, problem: null },
  });
  expect((await seen()).steps).not.toContain("publish");
  await expect(publishJob(outside, org.owner, row.id)).rejects.toMatchObject({ kind: "conflict" });
  expect(await waits()).toMatchObject([{ kind: "change_ready", action: "take" }]);

  const { generation } = await seen();
  await dismissJob(outside, org.owner, row.id, generation, true);
  expect((await seen()).settled).toBe(true);
  expect(await waits()).toEqual([]);

  const { id } = await saveConnection(outside, org.owner, {
    name: "Host",
    kind: "gitlab",
    config: { baseUrl: "https://git.example.test" },
    secret: "synthetic",
  });
  await hub.db.update(project).set({ connectionId: id }).where(eq(project.id, org.project.id));
  expect(await seen()).toMatchObject({ settled: null, steps: ["publish"] });
  expect(await waits()).toMatchObject([{ kind: "change_blocked", action: "publish" }]);
  await publishJob(outside, org.owner, row.id);
  const again = (await claim(outside, on.node))!;
  expect(again).toMatchObject({ job: { publishOnly: true } });
  expect(again.repository.patchOnly).toBeUndefined();
});

test("a retry holds the machine to the branch as Shift last saw it, until a person sends the job back", async () => {
  const { job: row } = await start();
  const back = (a: Assignment, done?: object) =>
    call(a, "release", { reason: "Restart.", cause: "node", lastSeq: 0, ...done });
  const first = await take(C);
  expect(first.repository.branchSha).toBeNull();
  await keep(first, B, "one");
  await back(first, { done: { summary: null } });
  // This one never got as far as to look.
  const second = (await claim(hub, on.node))!;
  expect(second).toMatchObject({ job: { publishOnly: true }, repository: { branchSha: C } });
  await back(second);
  const third = await take(C);
  expect(third.repository.branchSha).toBe(C);
  await finish(third, "updated", { head: B });
  await messageJob(hub, org.owner, row.id, "One more thing.");
  const fourth = await take(B);
  expect(fourth.repository.branchSha).toBeNull();
  await back(fourth);
  expect((await take(B)).repository.branchSha).toBe(B);
});

test("a host that is away has the job wait, then publish what the agent finished", async () => {
  const { job: row } = await start();
  const first = await take();
  await keep(first, A, "one");
  await call(first, "release", {
    reason: "The code host is away.",
    cause: "host",
    done: { summary: "All done." },
    lastSeq: 0,
  });
  expect(await view(row.id)).toMatchObject({
    state: "queued",
    wait: { on: "host" },
    summary: "All done.",
  });
  // A message is work for the agent after all.
  await messageJob(hub, org.owner, row.id, "And one more thing.");
  await hub.db.delete(breaker);
  expect((await take()).job).not.toHaveProperty("publishOnly");
});

test("a checkpoint back at base supersedes the last work bundle", async () => {
  await start();
  const a = await take();
  await keep(a, A, "discard");
  expect((await keep(a, C, "")).status).toBe(200);
  await call(a, "release", { reason: "Restart.", cause: "node", lastSeq: 0 });
  const next = await take();
  expect(next.repository).toMatchObject({ resumeRef: null, resumeSha: C });
  expect((await call(next, "work/read", {})).body).toHaveLength(0);
});

test("a later checkpoint on the host replaces what the hub kept", async () => {
  const { job: row } = await start();
  const first = await take();
  await keep(first, A, "one");
  const ref = `refs/lictory-shift/${row.id}/1/2`;
  const event = (seq: number, data: object) =>
    call(first, "events", {
      events: [{ seq, type: "checkpoint", at: new Date().toISOString(), data }],
    });
  // Only this attempt's own names count.
  await event(1, { ref: "hub", sha: B });
  await event(2, { ref: "refs/heads/main", sha: B });
  expect(await hub.db.select().from(jobWork).where(eq(jobWork.jobId, row.id))).toHaveLength(1);
  await event(3, { ref, sha: B });
  await call(first, "release", { reason: "Restart.", cause: "node", lastSeq: 3 });
  expect((await take()).repository).toMatchObject({ resumeRef: ref, resumeSha: B });
});

test("the node learns whether the code host said no or is only away", async () => {
  let status = 0;
  const host = createServer((_, res) => res.writeHead(status).end()).listen(0, "127.0.0.1");
  onTestFinished(() => void host.close());
  await once(host, "listening");
  const url = `http://127.0.0.1:${(host.address() as AddressInfo).port}/pay.git`;
  const { password } = gitTicket(hub, org.organizationId, org.project.id, "att1", "publish");
  const ask = () =>
    proxyGit(
      hub,
      org.organizationId,
      org.project.id,
      new Request("http://shift.test/x/info/refs?service=git-receive-pack", {
        headers: {
          authorization: `Basic ${Buffer.from(`shift:${password}`).toString("base64")}`,
        },
      }),
      async () => ({ jobId: "job1", branch: "b", remote: { url } }),
    );
  // Its own credential is fine, so a 401 would mislead it.
  for (const [said, told] of [
    [401, 403],
    [403, 403],
    [404, 404],
    [429, 429],
  ]) {
    status = said!;
    expect((await ask()).status).toBe(told);
  }
  status = 502;
  await expect(ask()).rejects.toMatchObject({ kind: "unavailable" });
});

const file = (path: string, more: Partial<DiffFile> = {}): DiffFile => ({
  path,
  status: "added",
  additions: 1,
  deletions: 0,
  patch: "+1",
  ...more,
});
test("people read the change while the agent works and after, and nobody else does", async () => {
  const { job: row } = await start();
  expect(await readDiff(hub, org.owner, row.id)).toMatchObject({ head: null, files: [] });
  const a = await take();
  const show = (files: DiffFile[], patch: string | null) =>
    call(a, "diff", { base: C, head: A, files, truncated: false, patch });
  const files = [file("one.txt"), file(".github/workflows/test.yml")];
  expect((await show(files, "From \u00fc\n")).status).toBe(200);
  expect(await readDiff(hub, org.owner, row.id)).toEqual({
    base: C,
    head: A,
    attemptId: a.attemptId,
    live: true,
    files,
    truncated: false,
    protected: [".github/workflows/test.yml"],
  });
  // Bytes, not characters.
  const { name, patch } = await readPatch(hub, org.owner, row.id);
  expect([name, patch.toString("hex")]).toEqual(["PAY-1.patch", "46726f6d20fc0a"]);

  await finish(a, "updated");
  expect((await readDiff(hub, org.owner, row.id)).live).toBe(false);
  expect((await show([], null)).status).toBe(409);

  const other = await addOrganization(hub);
  for (const read of [readDiff, readPatch])
    await expect(read(hub, other.owner, row.id)).rejects.toMatchObject({ kind: "not_found" });
  const foreign = await addNode(hub, other.owner, other.poolId);
  on = { ...foreign };
  expect((await show([], null)).status).toBe(409);
});

test("a follow-up that failed on the way is not merged automatically", async () => {
  const { job: row } = await start();
  await finish(await take(), "updated");
  await observed(row.id);
  const before = await gate(row.id);
  await messageJob(hub, org.owner, row.id, "Fix the leak.");
  const a = await take();
  await keep(a, B, "half");
  const ended = await call(a, "finish", {
    outcome: "failed",
    summary: null,
    error: "The job reached its time limit.",
    cause: "time_limit",
    pushed: null,
    headSha: null,
    held: null,
    lastSeq: 0,
    usage: null,
  });
  expect(ended.status).toBe(200);
  const now = await gate(row.id);
  expect(now.blockers).toEqual(before.blockers);
  expect(now.automaticBlockers.length).toBeGreaterThan(before.automaticBlockers.length);
});

test("a rejected follow-up blocks both merge paths even without a diff", async () => {
  const { job: row } = await start();
  await finish(await take(), "updated");
  await observed(row.id);
  const before = await gate(row.id);
  await messageJob(hub, org.owner, row.id, "Add CI.");
  const a = await take();
  await keep(a, B, "whole");
  await finish(a, "kept", { pushed: null, head: B, held: "No workflows." });
  const now = await gate(row.id);
  expect(now.blockers.length).toBeGreaterThan(before.blockers.length);
  expect(now.automaticBlockers.length).toBeGreaterThan(before.automaticBlockers.length);
  expect((await view(row.id)).steps).toContain("publish");
});

test("a machine learns which of its jobs are over, and nothing of another organization's", async () => {
  const other = await addOrganization(hub);
  const theirs = await startJob(hub, other.owner, {
    projectId: other.project.id,
    title: "Theirs",
    task: "Do it.",
  });
  await hub.db.update(job).set({ state: "completed" }).where(eq(job.id, theirs.job.id));
  const ended = await start();
  await hub.db.update(job).set({ state: "failed" }).where(eq(job.id, ended.job.id));
  const waits = await start();
  const given = await take();
  const jobs = [theirs, ended, waits].map((s) => s.job.id).concat("job_gone");
  const { status, body } = await call(given, "ended", { jobs });
  expect(status).toBe(200);
  expect(JSON.parse(body.toString())).toEqual({ ended: [ended.job.id] });
});
