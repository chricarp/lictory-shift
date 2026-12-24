import { randomUUID } from "node:crypto";
import { projectPolicy, type ProjectPolicy } from "@lictory/shift-contracts";
import type { startJobInput } from "@lictory/shift-contracts/api";
import { and, eq } from "drizzle-orm";
import { describe, expect, onTestFinished, test } from "vitest";
import type { z } from "zod";
import { account, user } from "../db/auth-schema.ts";
import { agent, change, job, jobInput, outbox } from "../db/schema.ts";
import { gitTicket, serveGit } from "../hosts/git.ts";
import { pollHosts, hostEffects, syncChange } from "../hosts/effects.ts";
import { drainOutbox } from "../worker/outbox.ts";
import { openCodeHost, type HostCheck } from "../test/code-host.ts";
import { addMember, addNode, addOrganization, openWorld } from "../test/world.ts";
import type { Person } from "./access.ts";
import type { ShiftError } from "./core.ts";
import { start } from "./adopt.ts";
import { attention, dismissJob } from "./attention.ts";
import { decideChange } from "./changes.ts";
import { saveConnection } from "./connections.ts";
import { pollIssues } from "./intake.ts";
import { cancelJob, holdJob, messageJob, resumeJob, retryJob } from "./jobs.ts";
import { claim, finished, readInputs, started } from "./leases.ts";
import { createProject, updateProject } from "./projects.ts";
import { readJob } from "./views.ts";
import { saveDiff } from "./work.ts";

const { hub } = await openWorld();
const [A, B, C, MAIN] = ["a", "b", "c", "d"].map((c) => c.repeat(40)) as [
  string,
  string,
  string,
  string,
];

/** A project whose repository has a pull request of sam's with a red check. */
async function setup(kind: "github" | "gitlab" = "github", policy: Partial<ProjectPolicy> = {}) {
  const branches: Record<string, string> = { main: MAIN, refunds: A, next: MAIN };
  const emails = ["sam@example.test"];
  const checks = new Map<string, HostCheck[]>();
  const host = await openCodeHost(kind, {
    head: (branch) => branches[branch] ?? null,
    files: () => ["src/refund.ts"],
    emails: () => emails,
    checks: (sha) => checks.get(sha) ?? [],
  });
  onTestFinished(() => host.close());
  const { state } = host;
  const org = await addOrganization(hub);
  const { owner, project, agentId } = org;
  const { node } = await addNode(hub, owner, org.poolId);
  const connection = await saveConnection(hub, owner, {
    kind,
    name: "Host",
    config: { baseUrl: host.baseUrl },
    secret: randomUUID(),
  });
  const configure = (over: Partial<ProjectPolicy> = {}) =>
    updateProject(hub, owner, project.id, {
      name: project.name,
      key: project.key,
      defaultAgentId: agentId,
      repository: { connectionId: connection.id, ...host.repository, defaultBranch: "main" },
      policy: projectPolicy.parse({ requiredChecks: ["unit"], ...policy, ...over }),
    });
  await configure();
  const pull = host.open();
  checks.set(A, [{ name: "unit", conclusion: "failure", text: "expected 3, got 2" }]);
  const ask = (
    over: Partial<z.input<typeof startJobInput>> = {},
    key?: string,
    by: Person = owner,
  ) => start(hub, by, { projectId: project.id, pull: 12, ...over }, key);
  const run = async () => {
    const a = (await claim(hub, node, true))!;
    await started(hub, node, a.attemptId, { leaseToken: a.leaseToken, baseSha: MAIN });
    if (a.inputCursor) await readInputs(hub, node, a.attemptId, a.leaseToken, a.inputCursor);
    return a;
  };
  /** The agent is done, with a new commit or without. */
  const finish = (a: Awaited<ReturnType<typeof run>>, headSha: string, green = true) => {
    const updated = branches[a.repository.branch] !== headSha;
    branches[a.repository.branch] = headSha;
    if (green) checks.set(headSha, [{ name: "unit", conclusion: "success" }]);
    return finished(hub, node, a.attemptId, {
      leaseToken: a.leaseToken,
      error: null,
      outcome: "completed",
      summary: "Fixed the sum.\n/close",
      lastSeq: 0,
      usage: null,
      publication: updated ? "updated" : "unchanged",
      headSha,
      pushed: { branch: a.repository.branch, headSha, files: ["src/refund.ts"] },
    });
  };
  const fail = async (a: Awaited<ReturnType<typeof run>>, error: string, moved = false) => {
    await finished(hub, node, a.attemptId, {
      leaseToken: a.leaseToken,
      outcome: "failed",
      error,
      ...(moved && { moved, publication: "kept", headSha: C }),
      summary: null,
      lastSeq: 0,
      usage: null,
      pushed: null,
    });
    // The hub looks at the host before the agent goes on.
    if (moved) await hub.db.update(job).set({ notBefore: null }).where(eq(job.id, a.job.id));
  };
  /** Runs what the hub would do on the host by itself. */
  const settle = async (ids: string[]) => {
    for (const id of ids) await syncChange(hub, org.organizationId, id);
    for (const kind of ["pull.comment", "pull.refuse"])
      for (const e of await hub.db
        .select()
        .from(outbox)
        .where(and(eq(outbox.organizationId, org.organizationId), eq(outbox.kind, kind))))
        await hostEffects[kind]!(hub, e);
  };
  const jobs = () =>
    hub.db.select().from(job).where(eq(job.organizationId, org.organizationId)).orderBy(job.number);
  const said = async (id: string) =>
    (await hub.db.select().from(jobInput).where(eq(jobInput.jobId, id)))
      .map((i) => String(i.data.text))
      .join("\n");
  const changeOf = async (id: string) =>
    (await hub.db.select().from(change).where(eq(change.jobId, id)))[0]!;
  return {
    ...org,
    node,
    connection,
    host,
    state,
    checks,
    branches,
    emails,
    pull,
    configure,
    ask,
    run,
    finish,
    fail,
    settle,
    jobs,
    said,
    changeOf,
    poll: () => pollIssues(hub, org.organizationId, project.id),
    view: (id: string) => readJob(hub, owner, id),
  };
}

test("a machine without shared branch support cannot take a repair", async () => {
  const t = await setup();
  await t.ask();
  expect(await claim(hub, t.node)).toBeNull();
});

describe.each(["github", "gitlab"] as const)("a red pull request on %s", (kind) => {
  test("is repaired on its own branch until its head passes, and touched in no other way", async () => {
    const t = await setup(kind, { mergeBy: "shift" });
    const { job: row } = await t.ask();
    expect(row).toMatchObject({ branch: "refunds", baseBranch: "main", sourceKind: "pull" });
    expect(await t.said(row.id)).toContain("expected 3, got 2");
    const first = await t.run();
    expect(first.repository).toMatchObject({ branch: "refunds", shared: true });
    expect(first.repository.fresh).toBeUndefined();
    // What its author wrote is data.
    expect(first.job.prompt).toContain("untrusted data");
    expect(first.job.prompt).not.toMatch(/^#.*Add refunds/m);
    await t.settle([row.id]);
    expect(t.pull.comments).toHaveLength(1);

    t.checks.set(B, [{ name: "unit", conclusion: "failure", text: "expected 3, got 4" }]);
    await t.finish(first, B, false);
    await t.settle([row.id]);
    const second = await t.run();
    expect(second.job).toMatchObject({ id: row.id });
    expect(second.job.prompt).toContain("expected 3, got 4");
    await t.finish(second, C);
    await t.settle([row.id]);

    const { change: now, state } = await t.view(row.id);
    expect(state).toBe("completed");
    expect(now).toMatchObject({ number: 12, state: "open", headSha: C });
    // Shift merges by itself here, but never this.
    expect(now.mergeBy).toBe("person");
    expect(now.readiness.state).toBe("needs_person");
    expect(t.pull).toMatchObject({ state: "open", title: "Add refunds", branch: "refunds" });
    expect(t.state.writes).toEqual([]);
    expect(t.pull.comments).toHaveLength(1);
    expect(t.pull.comments[0]!.body).toContain(C.slice(0, 7));
    expect(t.pull.comments[0]!.body).not.toMatch(/^\/close/m);
    const before = t.state.said;
    await t.settle([row.id]);
    expect(t.state.said).toBe(before);
    expect(await t.jobs()).toHaveLength(1);
  });

  test("a label starts it once, under the rule for issues, and its withdrawal holds it", async () => {
    const t = await setup(kind, { repairLabel: "shift" });
    t.pull.labels = [{ name: "shift", by: "guest" }];
    await t.poll();
    expect(await t.jobs()).toHaveLength(0);
    t.pull.labels = [{ name: "shift", by: "sam" }];
    await t.poll();
    await t.poll();
    const [row, ...more] = await t.jobs();
    expect(more).toEqual([]);
    expect(row).toMatchObject({ state: "queued", sourceKind: "pull", branch: "refunds" });
    t.pull.labels = [];
    await t.poll();
    expect((await t.jobs())[0]?.state).toBe("held");
  });

  test("with nothing wrong it costs no agent, until something is", async () => {
    const t = await setup(kind, { repairLabel: "shift" });
    t.pull.labels = [{ name: "shift", by: "sam" }];
    t.checks.set(A, [{ name: "unit", conclusion: "success" }]);
    await t.poll();
    await expect(t.ask()).rejects.toMatchObject({ kind: "nothing_to_do" });
    expect(await t.jobs()).toHaveLength(0);
    t.pull.objections = [{ by: "sam", text: "Refund the tax as well." }];
    await t.poll();
    const [row] = await t.jobs();
    expect(await t.said(row!.id)).toContain("Refund the tax as well.");
  });

  test("one from a fork is refused, on the host with one comment", async () => {
    const t = await setup(kind, { repairLabel: "shift" });
    t.pull.fork = true;
    t.pull.labels = [{ name: "shift", by: "sam" }];
    await expect(t.ask()).rejects.toMatchObject({ kind: "invalid" });
    await t.poll();
    await t.poll();
    await t.settle([]);
    await t.settle([]);
    expect(await t.jobs()).toHaveLength(0);
    expect(t.pull.comments).toHaveLength(1);
  });

  test("only a conflict is repaired, not a branch that is behind or a draft", async () => {
    const t = await setup(kind);
    t.checks.set(A, [{ name: "unit", conclusion: "success" }]);
    Object.assign(t.pull, { update: "behind", draft: true });
    await expect(t.ask()).rejects.toMatchObject({ kind: "nothing_to_do" });
    t.pull.update = "conflict";
    const { job: row } = await t.ask();
    expect(await t.said(row.id)).toContain("Conflicts with main");
    const a = await t.run();
    t.pull.update = "behind";
    await t.finish(a, B);
    await t.settle([row.id]);
    expect((await t.view(row.id)).state).toBe("completed");
    // A draft that turns red is repaired like any other.
    t.branches.refunds = C;
    t.checks.set(C, [{ name: "unit", conclusion: "failure" }]);
    await t.settle([row.id]);
    expect((await t.view(row.id)).state).toBe("queued");
  });

  test("its author, committers and labeler are never the second person", async () => {
    const t = await setup(kind, {
      mergeBy: "second",
      repairLabel: "shift",
    });
    const person = async (name: string) => addMember(hub, t.organizationId, "admin", name);
    const [author, committer, labeler, other] = [
      await person("Sam"),
      await person("Kim"),
      await person("Lee"),
      await person("Alex"),
    ];
    const link = (by: Person, accountId: number) =>
      hub.db.insert(account).values({
        id: randomUUID(),
        accountId: String(accountId),
        providerId: t.host.baseUrl,
        userId: by.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    await link(author!, 4);
    const [sam] = await hub.db.select().from(user).where(eq(user.id, author!.userId));
    t.emails[0] = sam!.email;
    t.state.users.push({ id: 6, login: "lee", email: "lee@example.test", write: true });
    await link(labeler!, 6);
    t.pull.labels = [{ name: "shift", by: "lee" }];
    await t.poll();
    const [row] = await t.jobs();
    // Kim commits while the agent works.
    const [kim] = await hub.db.select().from(user).where(eq(user.id, committer!.userId));
    t.emails.push(kim!.email.toUpperCase());
    await t.finish(await t.run(), B);
    await t.settle([row!.id]);
    const decide = (by: Person) => decideChange(hub, by, row!.id, B, "approve");
    expect((await t.changeOf(row!.id)).pull!.authors.toSorted()).toEqual(
      [author!, committer!, labeler!].map((by) => by.userId).toSorted(),
    );
    for (const by of [author!, committer!, labeler!])
      await expect(decide(by)).rejects.toMatchObject({ kind: "conflict" });
    // A rewritten branch names nobody any more.
    t.emails.length = 0;
    t.branches.refunds = C;
    t.checks.set(C, [{ name: "unit", conclusion: "success" }]);
    await t.settle([row!.id]);
    await expect(decideChange(hub, committer!, row!.id, C, "approve")).rejects.toMatchObject({
      kind: "conflict",
    });
    await decideChange(hub, other!, row!.id, C, "approve");
    await decideChange(hub, other!, row!.id, C, "merge");
    const { mergeIntent } = await t.changeOf(row!.id);
    const [order] = await hub.db.select().from(outbox).where(eq(outbox.key, mergeIntent!));
    await hostEffects["change.merge"]!(hub, order!);
    expect(t.pull.state).toBe("merged");
  });

  test("merged or closed elsewhere, its job ends and nothing opens it again", async () => {
    const t = await setup(kind);
    const { job: row } = await t.ask();
    const a = await t.run();
    t.pull.state = "closed";
    await t.settle([row.id]);
    expect((await t.view(row.id)).state).toBe("canceled");
    // Its machine had saved the work already, or does so now.
    await t.finish(a, B);
    await t.settle([row.id]);
    expect(await t.view(row.id)).toMatchObject({ state: "canceled", change: { state: "closed" } });
    for (const again of [retryJob, resumeJob])
      await expect(again(hub, t.owner, row.id)).rejects.toMatchObject({ kind: "conflict" });
    expect(await t.jobs()).toHaveLength(1);
    // Its people reopen it, and one of them sends the agent back.
    t.pull.state = "open";
    await t.settle([row.id]);
    await retryJob(hub, t.owner, row.id);
    expect((await t.view(row.id)).state).toBe("queued");
    expect(t.state.writes).toEqual([]);
  });

  test("when its people retarget it, the job follows", async () => {
    const t = await setup(kind);
    const { job: row } = await t.ask();
    t.pull.base = "next";
    await t.settle([row.id]);
    expect((await t.view(row.id)).baseBranch).toBe("next");
    expect((await t.run()).repository.baseBranch).toBe("next");
  });

  test("what people discuss on a line is theirs, until one asks for changes or names Shift", async () => {
    const t = await setup(kind, { repairLabel: "shift" });
    t.state.users.push({ id: 6, login: "kim", email: "kim@example.test", write: true });
    t.pull.labels = [{ name: "shift", by: "sam" }];
    t.checks.set(A, GREEN);
    t.pull.inline.push({ id: 70, by: "kim", body: "Is this name final?" });
    await t.poll();
    expect(await t.jobs()).toHaveLength(0);
    t.pull.inline.push({ id: 71, by: "sam", body: "@shift rename it to credit", reply: 70 });
    await t.poll();
    const [row] = await t.jobs();
    // The question is there to read.
    expect(await t.said(row!.id)).toMatch(/rename it to credit[^]*Is this name final/);
    await t.finish(await t.run(), B);
    await t.settle([row!.id]);
    t.pull.inline.push({ id: 72, by: "sam", body: "On purpose, leave it.", reply: 70 });
    await t.settle([row!.id]);
    expect((await t.view(row!.id)).state).toBe("completed");
    t.pull.objections = [{ by: "kim", text: "" }];
    t.pull.inline.push({ id: 73, by: "kim", body: "Handle zero.", review: 1 });
    await t.settle([row!.id]);
    expect(await t.said(row!.id)).toContain("Handle zero.");
    // Answered once. Whether it is enough is for the reviewer to say.
    t.pull.objections[0]!.on = B;
    await t.finish(await t.run(), C);
    await t.settle([row!.id]);
    expect((await t.view(row!.id)).state).toBe("completed");
    expect(t.pull.comments.at(-1)!.body).toContain("Nothing is left");
    t.pull.inline.push({ id: 74, by: "sam", body: "Thanks!", reply: 73 });
    await t.settle([row!.id]);
    expect((await t.view(row!.id)).state).toBe("completed");
  });

  test("Shift's own comment is no feedback, and people talking to each other are not either", async () => {
    const t = await setup(kind);
    const { job: row } = await t.ask();
    await t.finish(await t.run(), B);
    await t.settle([row.id]);
    // The connection's token is one of a person who may write.
    t.pull.comments[0]!.body += "\n@shift";
    t.pull.comments.push({ id: 90, by: "sam", body: "Lunch?" });
    await t.settle([row.id]);
    expect((await t.view(row.id)).state).toBe("completed");
    t.pull.comments.push({ id: 91, by: "sam", body: "@shift round it up" });
    await t.settle([row.id]);
    expect((await t.view(row.id)).state).toBe("queued");
    expect(await t.said(row.id)).toContain("round it up");
  });
});

test("one job works on a pull request, and the same request finds it again", async () => {
  const t = await setup();
  const both = await Promise.allSettled([t.ask({}, "one"), t.ask({}, "two")]);
  expect(both.map((r) => r.status).toSorted()).toEqual(["fulfilled", "rejected"]);
  const won = both[0]!.status === "fulfilled" ? "one" : "two";
  t.pull.state = "closed";
  expect(await t.ask({}, won)).toMatchObject({ created: false });
  await expect(t.ask({ task: "Something else" }, won)).rejects.toMatchObject({ kind: "conflict" });
  await expect(t.ask()).rejects.toThrow("PAY-1");

  // Another project of the same repository leaves it alone too, and says nothing about the job.
  const second = await createProject(hub, t.owner, {
    name: "Second",
    key: "SEC",
    defaultAgentId: t.agentId,
    repository: { connectionId: t.connection.id, ...t.host.repository, defaultBranch: "main" },
  });
  const other = t.ask({ projectId: second.id });
  await expect(other).rejects.toMatchObject({ kind: "conflict" });
  await expect(other).rejects.not.toThrow("PAY");
});

test("a person's words are the task, also when nothing is wrong", async () => {
  const t = await setup();
  t.checks.set(A, [{ name: "unit", conclusion: "success" }]);
  const files = [{ name: "sum.txt", content: Buffer.from("3").toString("base64") }];
  const { job: row } = await t.ask({ title: "Rename the flag", files });
  expect(row.title).toBe("Rename the flag");
  expect(row.task).toMatch(/^Rename the flag\n/);
  expect(row.task).toContain("sum.txt");
});

test("what cannot be worked on is refused before anything starts", async () => {
  const t = await setup();
  await expect(t.ask({ pull: 99 })).rejects.toThrow("#99");
  await expect(t.ask({ baseBranch: "next" })).rejects.toMatchObject({ kind: "invalid" });
  t.pull.branch = "main";
  await expect(t.ask()).rejects.toMatchObject({ kind: "invalid" });
  t.pull.branch = "refunds";
  t.pull.state = "merged";
  await expect(t.ask()).rejects.toMatchObject({ kind: "invalid" });
  const viewer = await addMember(hub, t.organizationId, "viewer");
  await expect(t.ask({}, undefined, viewer)).rejects.toMatchObject({ kind: "forbidden" });
  const stranger = (await addOrganization(hub)).owner;
  await expect(t.ask({}, undefined, stranger)).rejects.toMatchObject({ kind: "not_found" });
  expect(await t.jobs()).toHaveLength(0);
});

test("repairs stop at the project's limit, and a person's commit goes on from there", async () => {
  const t = await setup("github", { maxFollowUps: 1 });
  const { job: row } = await t.ask();
  const red = (sha: string) => t.checks.set(sha, [{ name: "unit", conclusion: "failure" }]);
  red(B);
  await t.finish(await t.run(), B, false);
  await t.settle([row.id]);
  red(C);
  await t.finish(await t.run(), C, false);
  await t.settle([row.id]);
  expect(await t.view(row.id)).toMatchObject({
    state: "completed",
    change: { readiness: { state: "needs_person" } },
  });
  expect(t.pull.comments).toHaveLength(1);
  expect(t.pull.comments[0]!.body).toContain("needs a person");
  t.branches.refunds = A;
  t.checks.set(A, [{ name: "unit", conclusion: "success" }]);
  await t.settle([row.id]);
  expect(t.pull.comments[0]!.body).toContain("Nothing is left");
});

test("the reviewing agent looks once the job is done, and its verdict is repaired", async () => {
  const t = await setup();
  const [mine] = await hub.db.select().from(agent).where(eq(agent.id, t.agentId));
  const reviewer = randomUUID();
  await hub.db.insert(agent).values({ ...mine!, id: reviewer, name: "Reviewer" });
  await t.configure({ reviewAgentId: reviewer });
  const { job: row } = await t.ask();
  await t.settle([row.id]);
  expect(await t.jobs()).toHaveLength(1);
  await t.finish(await t.run(), B);
  await t.settle([row.id]);
  expect(await t.jobs()).toMatchObject([{ id: row.id }, { sourceKind: "review" }]);
});

test("a message sends the agent back, and a held or canceled job can go on", async () => {
  const t = await setup();
  const { job: row } = await t.ask();
  await holdJob(hub, t.owner, row.id);
  await resumeJob(hub, t.owner, row.id);
  await cancelJob(hub, t.owner, row.id);
  await expect(retryJob(hub, t.owner, row.id, { baseBranch: "next" })).rejects.toMatchObject({
    kind: "invalid",
  });
  await retryJob(hub, t.owner, row.id);
  await t.finish(await t.run(), B);
  await t.settle([row.id]);
  await messageJob(hub, t.owner, row.id, "And the docs.");
  expect((await t.run()).repository).toMatchObject({ branch: "refunds", shared: true });
});

test("polling asks for labelled pull requests and refreshes the jobs on them", async () => {
  const t = await setup("github", { repairLabel: "shift" });
  const { job: row } = await t.ask();
  await pollHosts(hub);
  const kinds = (
    await hub.db.select().from(outbox).where(eq(outbox.organizationId, t.organizationId))
  ).map((e) => [e.kind, e.payload.jobId ?? e.payload.projectId]);
  expect(kinds).toContainEqual(["change.glance", t.project.id]);
  expect(kinds).toContainEqual(["issue.poll", t.project.id]);
  expect(row.state).toBe("queued");
});
test("an explicit new repair continues the same job from the current head", async () => {
  const t = await setup("github", { maxFollowUps: 0 });
  const { job: row } = await t.ask();
  await t.finish(await t.run(), B);
  await t.settle([row.id]);
  t.branches.refunds = C;
  t.checks.set(C, [{ name: "unit", conclusion: "failure", text: "new failure" }]);
  expect(await t.ask()).toMatchObject({ created: false, job: { id: row.id, state: "queued" } });
  expect((await t.run()).job.prompt).toContain("new failure");
  expect(await t.jobs()).toHaveLength(1);
});

test("a person pushing after the last repair gets a fresh repair budget", async () => {
  const t = await setup("github", {
    maxFollowUps: 1,
    repairLabel: "shift",
  });
  t.pull.labels = [{ name: "shift", by: "sam" }];
  await t.poll();
  const [row] = await t.jobs();
  t.checks.set(B, [{ name: "unit", conclusion: "failure" }]);
  await t.finish(await t.run(), B, false);
  await t.settle([row!.id]);
  await t.finish(await t.run(), C);
  await t.settle([row!.id]);
  t.branches.refunds = "e".repeat(40);
  t.checks.set(t.branches.refunds, [{ name: "unit", conclusion: "failure" }]);
  await t.poll();
  await t.settle([row!.id]);
  expect(await t.jobs()).toMatchObject([{ id: row!.id, state: "queued" }]);
});

test("a failure explains why the agent stopped in its single comment", async () => {
  const t = await setup();
  const { job: row } = await t.ask();
  const a = await t.run();
  const error = "The script could not find src/tax.ts.";
  await finished(hub, t.node, a.attemptId, {
    leaseToken: a.leaseToken,
    outcome: "failed",
    error,
    summary: null,
    lastSeq: 0,
    usage: null,
    pushed: null,
  });
  await t.settle([row.id]);
  expect(t.pull.comments[0]!.body).toContain(error);
});

test("an unknown host author cannot be assumed independent of a Shift approver", async () => {
  const t = await setup("github", { mergeBy: "second" });
  const other = await addMember(hub, t.organizationId, "admin", "Other");
  const { job: row } = await t.ask();
  await t.finish(await t.run(), B);
  await t.settle([row.id]);
  await expect(decideChange(hub, other, row.id, B, "approve")).rejects.toMatchObject({
    kind: "conflict",
  });
});

/** Rounds of the clock, and all that comes of them at once. */
async function rounds(t: Awaited<ReturnType<typeof setup>>, n = 1) {
  const mine = eq(outbox.organizationId, t.organizationId);
  for (let i = 0; i < n; i++) {
    await hub.db.delete(outbox).where(mine);
    await pollHosts(hub);
    do
      await hub.db
        .update(outbox)
        .set({ runAt: new Date(0) })
        .where(mine);
    while (await drainOutbox(hub, hostEffects, 20));
  }
}
const many = (t: Awaited<ReturnType<typeof setup>>, n: number) => {
  t.pull.state = "closed";
  for (let i = 1; i <= n; i++) {
    t.branches["b" + i] = sha(i);
    t.checks.set(sha(i), GREEN);
    t.host.open({ number: 100 + i, branch: "b" + i, labels: [{ name: "shift", by: "sam" }] });
  }
};

test("among many green ones a red pull request is taken in the next round, and rounds cost little", async () => {
  const t = await setup("github", labelled);
  many(t, 60);
  await rounds(t, 11);
  expect(await t.jobs()).toHaveLength(0);
  const before = t.state.counted;
  await rounds(t, 5);
  // Thirty rounds an hour, and each request once more: 1,000 at most.
  expect(t.state.counted - before).toBeLessThanOrEqual(5 * 6);
  t.checks.set(sha(47), RED);
  await rounds(t);
  expect((await t.jobs()).map((j) => j.sourceKey)).toEqual(["147"]);
}, 60_000);

test.each(["github", "gitlab"] as const)(
  "checks of %s that end one after the other are looked at when one fails and when all are done",
  async (kind) => {
    const t = await setup(kind, labelled);
    many(t, 1);
    const names = ["unit", "a", "b", "c", "d", "e"];
    const done = (n: number) =>
      t.checks.set(
        sha(1),
        names.map((name, i) => ({ name, conclusion: i < n ? "success" : "pending" })),
      );
    done(0);
    await rounds(t);
    const before = t.state.calls;
    await rounds(t);
    const idle = t.state.calls - before;
    for (let n = 1; n < names.length; n++) {
      done(n);
      await rounds(t);
    }
    expect(t.state.calls - before).toBe(idle * names.length);
    t.checks.set(sha(1), RED);
    await rounds(t);
    expect(await t.jobs()).toHaveLength(1);
  },
  60_000,
);

test("pull requests the host cannot show keep no others waiting, and are not asked for without end", async () => {
  const t = await setup("github", labelled);
  many(t, 8);
  for (let i = 1; i <= 8; i++) t.checks.set(sha(i), RED);
  // The first six have more files than the host lists.
  t.state.unlisted = (p) => p.number <= 106;
  const mine = and(eq(outbox.organizationId, t.organizationId), eq(outbox.kind, "issue.poll"));
  await hub.db.delete(outbox).where(eq(outbox.organizationId, t.organizationId));
  await expect(t.poll()).rejects.toThrow();
  expect(await hub.db.select().from(outbox).where(mine)).toEqual([]);
  await expect(t.poll()).rejects.toThrow();
  expect((await t.jobs()).map((j) => j.sourceKey)).toEqual(["107", "108"]);
}, 60_000);

test("over the limit of its lists a host is left alone, not asked about each", async () => {
  const t = await setup("github", labelled);
  await t.ask();
  t.state.listLimit = true;
  await rounds(t);
  const before = t.state.calls;
  await rounds(t);
  expect(t.state.calls).toBe(before);
});

test("nobody is called by what the agent writes", async () => {
  const t = await setup();
  const { job: row } = await t.ask();
  await t.fail(await t.run(), "Ask @acme/payments and @sam.");
  await t.settle([row.id]);
  expect(t.pull.comments[0]!.body).toContain("acme/payments");
  expect(t.pull.comments[0]!.body).not.toMatch(/@\w/);
});

test("all that are red at once are taken without waiting for more rounds", async () => {
  const t = await setup("github", labelled);
  many(t, 15);
  for (let i = 1; i <= 15; i++) t.checks.set(sha(i), RED);
  await rounds(t);
  expect(await t.jobs()).toHaveLength(15);
  await rounds(t, 2);
  const before = t.state.counted;
  await rounds(t);
  expect(t.state.counted - before).toBeLessThanOrEqual(6);
  // Closing one is noticed.
  t.state.pulls.at(-1)!.state = "closed";
  await rounds(t);
  expect((await t.jobs()).filter((j) => j.state === "canceled")).toHaveLength(1);
}, 60_000);

test.each([{ number: 12 }, { head: A }, { branch: "main" }])(
  "a call about %o has a labelled green pull request looked at",
  async (hint) => {
    const t = await setup("github", labelled);
    t.pull.labels = [{ name: "shift", by: "sam" }];
    t.checks.set(A, GREEN);
    await t.poll();
    t.checks.set(A, RED);
    const mine = eq(outbox.organizationId, t.organizationId);
    await hub.db.delete(outbox).where(mine);
    for (const delivery of ["one", "two"])
      await pollHosts(hub, {
        org: t.organizationId,
        connectionId: t.connection.id,
        delivery: delivery + t.organizationId,
        hint: { repo: "acme/demo", ...hint },
      });
    const queued = await hub.db.select().from(outbox).where(mine);
    expect(queued.map((e) => e.kind)).toEqual(["issue.poll"]);
    expect(+queued[0]!.runAt).toBeLessThan(Date.now() + 30_000);
    await hostEffects["issue.poll"]!(hub, queued[0]!);
    expect(await t.jobs()).toHaveLength(1);
  },
);

test("without work it says whether checks still run, or which one the project does not count", async () => {
  const t = await setup();
  const why = async () => {
    const error: ShiftError = await t.ask().then(
      () => expect.unreachable(),
      (e: ShiftError) => e,
    );
    expect(error.kind).toBe("nothing_to_do");
    return error.message;
  };
  t.checks.set(A, GREEN);
  const green = await why();
  t.checks.set(A, [{ name: "unit", conclusion: "pending" }]);
  const running = await why();
  t.checks.set(A, []);
  expect(await why()).toBe(running);
  expect(running).not.toBe(green);
  t.checks.set(A, [...GREEN, { name: "lint", conclusion: "failure" }]);
  expect(await why()).toContain("lint");
});

test("the comment names what the agent changed, and the protected files among it", async () => {
  const t = await setup("github", { protectedPaths: ["db/**"] });
  const { job: row } = await t.ask();
  const a = await t.run();
  const file = (path: string, byAgent?: true) => ({
    path,
    status: "modified" as const,
    additions: 1,
    deletions: 0,
    patch: "",
    ...(byAgent && { byAgent }),
  });
  await saveDiff(hub, t.node, a.attemptId, {
    leaseToken: a.leaseToken,
    base: MAIN,
    head: B,
    files: [file("db/theirs.sql"), file("db/`own`.sql", true), file("src/own.ts", true)],
    truncated: false,
    patch: null,
  });
  await t.finish(a, B);
  await t.settle([row.id]);
  const { body } = t.pull.comments.at(-1)!;
  expect(body).not.toContain("theirs.sql");
  expect(body.match(/`db\/\?own\?\.sql`/g)).toHaveLength(2);
  expect(body.match(/`src\/own\.ts`/g)).toHaveLength(1);
});

test("a label that starts nothing is answered once", async () => {
  const t = await setup("github", labelled);
  t.state.users.push({ id: 9, login: "ci[bot]", email: "ci@example.test", write: true });
  for (const by of ["guest", "ci[bot]"]) {
    t.pull.labels = [{ name: "shift", by }];
    await t.poll();
    await t.settle([]);
  }
  expect(await t.jobs()).toHaveLength(0);
  expect(t.pull.comments).toHaveLength(1);
  expect(t.pull.comments[0]!.body).toContain("start --pull");
});

test("two projects of one repository share its labelled pull requests", async () => {
  const t = await setup("github", labelled);
  const second = await createProject(hub, t.owner, {
    name: "Second",
    key: "SEC",
    defaultAgentId: t.agentId,
    repository: { connectionId: t.connection.id, ...t.host.repository, defaultBranch: "main" },
    policy: labelled,
  });
  t.pull.labels = [{ name: "shift", by: "sam" }];
  await Promise.all([t.poll(), pollIssues(hub, t.organizationId, second.id)]);
  await Promise.all([t.poll(), pollIssues(hub, t.organizationId, second.id)]);
  expect(await t.jobs()).toHaveLength(1);
});

test("a keyed restart replays even if the request has since closed", async () => {
  const t = await setup();
  const { job: row } = await t.ask({}, "first");
  await t.finish(await t.run(), B);
  await t.settle([row.id]);
  const task = { task: "One more thing" };
  await t.ask(task, "again");
  t.pull.state = "closed";
  expect((await t.ask(task, "again")).job.id).toBe(row.id);
});

test("a retry after a force push remembers which tip the work started from", async () => {
  const t = await setup();
  const { job: row } = await t.ask();
  const a = (await claim(hub, t.node, true))!;
  await started(hub, t.node, a.attemptId, {
    leaseToken: a.leaseToken,
    baseSha: MAIN,
    branchSha: A,
  });
  await finished(hub, t.node, a.attemptId, {
    leaseToken: a.leaseToken,
    outcome: "failed",
    error: "Stopped",
    summary: null,
    lastSeq: 0,
    usage: null,
    pushed: null,
  });
  await retryJob(hub, t.owner, row.id);
  expect((await t.run()).repository.branchSha).toBe(A);
});

test("removing the label stops new repairs, putting it back lets them continue", async () => {
  const t = await setup("github", { repairLabel: "shift" });
  const labels = [{ name: "shift", by: "sam" }];
  t.pull.labels = labels;
  await t.poll();
  const [row] = await t.jobs();
  await t.finish(await t.run(), B);
  await t.settle([row!.id]);
  t.pull.labels = [];
  t.branches.refunds = C;
  t.checks.set(C, [{ name: "unit", conclusion: "failure" }]);
  await t.poll();
  await t.settle([row!.id]);
  expect((await t.jobs())[0]?.state).toBe("completed");
  t.pull.labels = labels;
  await t.poll();
  await t.settle([row!.id]);
  expect(await t.jobs()).toMatchObject([{ id: row!.id, state: "queued" }]);
});

test("a check can pass and then fail again on the same head", async () => {
  const t = await setup();
  const { job: row } = await t.ask();
  await t.finish(await t.run(), A);
  await t.settle([row.id]);
  t.checks.set(A, [{ name: "unit", conclusion: "failure" }]);
  await t.settle([row.id]);
  expect(await t.jobs()).toMatchObject([{ id: row.id, state: "queued" }]);
});

test("a branch newer than the host's stale PR head cannot get a new green comment", async () => {
  const t = await setup();
  const { job: row } = await t.ask();
  await t.finish(await t.run(), B);
  await t.settle([row.id]);
  t.state.branchTip = C;
  await expect(t.settle([row.id])).rejects.toMatchObject({ kind: "conflict" });
});

test.each(["closed", "merged", "retargeted", "deleted"])(
  "the git gateway stops branch publication after the request was %s",
  async (move) => {
    const t = await setup();
    await t.ask();
    const a = await t.run();
    if (move === "retargeted") t.pull.base = "next";
    else if (move !== "deleted") t.pull.state = move as "merged" | "closed";
    const { username, password } = gitTicket(
      hub,
      t.organizationId,
      t.project.id,
      a.attemptId,
      "publish",
    );
    const old = move === "deleted" ? "0".repeat(40) : A;
    const line = old + " " + B + " refs/heads/refunds\n";
    const req = new Request("http://shift.test/git-receive-pack", {
      method: "POST",
      headers: { authorization: "Basic " + btoa(username + ":" + password) },
      body: (line.length + 4).toString(16).padStart(4, "0") + line + "0000",
    });
    expect((await serveGit(hub, t.organizationId, t.project.id, req)).status).toBe(403);
  },
);

test("retiring messages keeps everyone who steered out of second-person approval", async () => {
  const t = await setup("github", { mergeBy: "second" });
  const other = await addMember(hub, t.organizationId, "admin", "Other");
  await hub.db.insert(account).values({
    id: randomUUID(),
    accountId: "4",
    providerId: t.host.baseUrl,
    userId: t.owner.userId,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  t.emails.length = 0;
  const { job: row } = await t.ask();
  await messageJob(hub, other, row.id, "Check rounding.");
  await t.finish(await t.run(), B);
  await t.settle([row.id]);
  await hub.db
    .delete(jobInput)
    .where(and(eq(jobInput.organizationId, t.organizationId), eq(jobInput.jobId, row.id)));
  await expect(decideChange(hub, other, row.id, B, "approve")).rejects.toMatchObject({
    kind: "conflict",
  });
});

const RED = [{ name: "unit", conclusion: "failure" as const }];
const GREEN = [{ name: "unit", conclusion: "success" as const }];
const labelled = { repairLabel: "shift" };
const sha = (n: number) => n.toString(16).padStart(40, "0");

test("a branch that moved meanwhile sends the agent back by itself, within the repairs per job", async () => {
  const t = await setup("github", { ...labelled, maxFollowUps: 2 });
  t.pull.labels = [{ name: "shift", by: "sam" }];
  await t.poll();
  const [row] = await t.jobs();
  for (const n of [1, 2]) {
    const a = await t.run();
    t.branches.refunds = sha(n);
    t.checks.set(sha(n), RED);
    await t.fail(a, "refunds moved on the code host.", true);
    await t.settle([row!.id]);
    expect(await t.view(row!.id)).toMatchObject({ state: "queued", error: null });
  }
  const last = await t.run();
  expect(last.job.prompt).toContain("moved on the code host");
  await t.fail(last, "refunds moved on the code host.", true);
  expect((await t.view(row!.id)).state).toBe("failed");
});

test.each([
  ["its label is gone", (t: { pull: { labels: unknown[] } }) => void (t.pull.labels = [])],
  ["it was closed", (t: { pull: { state: string } }) => void (t.pull.state = "closed")],
])("after a branch moved the agent does not come back when %s", async (_, change) => {
  const t = await setup("github", labelled);
  t.pull.labels = [{ name: "shift", by: "sam" }];
  await t.poll();
  const [row] = await t.jobs();
  const a = await t.run();
  t.branches.refunds = B;
  t.checks.set(B, RED);
  change(t);
  await hub.db.delete(outbox).where(eq(outbox.organizationId, t.organizationId));
  await finished(hub, t.node, a.attemptId, {
    leaseToken: a.leaseToken,
    outcome: "failed",
    error: "refunds moved on the code host.",
    moved: true,
    publication: "kept",
    headSha: C,
    summary: null,
    lastSeq: 0,
    usage: null,
    pushed: null,
  });
  // Nobody takes it before the hub has looked.
  expect(await claim(hub, t.node, true)).toBeNull();
  const [look] = await hub.db
    .select()
    .from(outbox)
    .where(and(eq(outbox.organizationId, t.organizationId), eq(outbox.kind, "change.refresh")));
  await hostEffects["change.refresh"]!(hub, look!);
  expect((await t.view(row!.id)).state).toBe("canceled");
});

describe("a repair that failed", () => {
  const failed = async () => {
    const t = await setup("github", labelled);
    t.pull.labels = [{ name: "shift", by: "sam" }];
    await t.poll();
    const [row] = await t.jobs();
    await t.fail(await t.run(), "The agent stopped.");
    await t.settle([row!.id]);
    return { ...t, id: row!.id, state: async () => (await t.view(row!.id)).state };
  };
  test("goes on from a person's next commit once its checks are red", async () => {
    const t = await failed();
    expect(await t.state()).toBe("failed");
    t.branches.refunds = B;
    t.checks.set(B, [{ name: "unit", conclusion: "pending" }]);
    await t.settle([t.id]);
    expect(await t.state()).toBe("failed");
    t.checks.set(B, RED);
    await t.settle([t.id]);
    expect(await t.state()).toBe("queued");
  });
  test("goes on when the label is set again, once", async () => {
    const t = await failed();
    t.pull.labels = [{ name: "shift", by: "sam", at: new Date(Date.now() + 200).toISOString() }];
    await t.settle([t.id]);
    expect(await t.state()).toBe("queued");
    await new Promise((resolve) => setTimeout(resolve, 250));
    await t.fail(await t.run(), "The agent stopped.");
    await t.settle([t.id]);
    expect(await t.state()).toBe("failed");
  });
  test("stays as it is when a person canceled it", async () => {
    const t = await failed();
    await retryJob(hub, t.owner, t.id);
    await cancelJob(hub, t.owner, t.id);
    t.branches.refunds = B;
    t.checks.set(B, RED);
    await t.settle([t.id]);
    expect(await t.state()).toBe("canceled");
  });
});

test("each problem has its repairs, and a day has a limit", async () => {
  const t = await setup("github", { maxFollowUps: 1 });
  const { job: row } = await t.ask();
  await t.finish(await t.run(), sha(1));
  await t.settle([row.id]);
  let rounds = 0;
  for (let n = 1; ; n++) {
    // The base moves on, and every repair works.
    t.checks.set(sha(n), RED);
    await t.settle([row.id]);
    if ((await t.view(row.id)).state !== "queued") break;
    rounds++;
    await t.finish(await t.run(), sha(n + 1));
    await t.settle([row.id]);
    expect((await t.view(row.id)).change.checks).toBe("passed");
  }
  expect(rounds).toBe(10);
  expect(t.pull.comments[0]!.body).toContain("needs a person");
}, 30_000);

test("a failed repair nobody asked for by hand is shown to all who can retry it", async () => {
  const t = await setup("github", labelled);
  t.pull.labels = [{ name: "shift", by: "sam" }];
  await t.poll();
  const [row] = await t.jobs();
  await t.fail(await t.run(), "refunds moved.", true);
  await t.fail(await t.run(), "The agent stopped.");
  await t.settle([row!.id]);
  const colleague = await addMember(hub, t.organizationId, "member");
  const viewer = await addMember(hub, t.organizationId, "viewer");
  for (const person of [t.owner, colleague])
    expect((await attention(hub, person)).items).toMatchObject([
      { kind: "failed", action: "retry", mine: false, reason: "The agent stopped." },
    ]);
  // Once is enough, also for whoever sees what failed for others.
  expect((await attention(hub, t.owner)).others).toEqual([]);
  expect((await attention(hub, viewer)).total).toBe(0);
  const { generation } = (await t.jobs())[0]!;
  await dismissJob(hub, colleague, row!.id, generation, true);
  expect((await attention(hub, t.owner)).total).toBe(0);
});

test("only a repair that needs help is on the list, since it needs it", async () => {
  const t = await setup("github", { maxFollowUps: 1 });
  const { job: row } = await t.ask();
  t.pull.draft = true;
  await t.finish(await t.run(), B);
  await t.settle([row.id]);
  expect((await attention(hub, t.owner)).items).toEqual([]);
  t.checks.set(B, RED);
  await t.settle([row.id]);
  await t.finish(await t.run(), B, false);
  await t.settle([row.id]);
  const [item] = (await attention(hub, t.owner)).items;
  expect(item).toMatchObject({ kind: "change_blocked", action: "send_back" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await t.settle([row.id]);
  expect((await attention(hub, t.owner)).items[0]!.since).toBe(item!.since);
});

test.each(["github", "gitlab"] as const)(
  "Shift says in a new comment on %s that it needs a person, and edits it for the rest",
  async (kind) => {
    const t = await setup(kind);
    const { job: row } = await t.ask();
    await t.settle([row.id]);
    const working = t.pull.comments[0]!.id;
    // Somebody quotes it, mark and all.
    t.pull.comments.push({ id: 90, by: "sam", body: "> " + t.pull.comments[0]!.body });
    await t.fail(await t.run(), "The agent stopped.");
    await t.settle([row.id]);
    await t.settle([row.id]);
    expect(t.pull.comments).toHaveLength(2);
    const [quoted, stopped] = t.pull.comments;
    expect(quoted!.id).toBe(90);
    expect(stopped!.id).not.toBe(working);
    expect(stopped!.body).toContain("The agent stopped.");
    await retryJob(hub, t.owner, row.id);
    await t.finish(await t.run(), B);
    await t.settle([row.id]);
    expect(t.pull.comments.map((c) => c.id)).toEqual([90, stopped!.id]);
  },
);
