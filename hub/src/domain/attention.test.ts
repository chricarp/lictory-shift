import { createToken } from "../auth/tokens.ts";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { addMember, addOrganization, addNode, openWorld } from "../test/world.ts";
import { attention, dismissJob, summary } from "./attention.ts";
import { startJob } from "./jobs.ts";
import { listJobs, readJob } from "./views.ts";
import { change, job, jobRequest, node as machine } from "../db/schema.ts";
import { claim, heartbeat } from "./leases.ts";
import { listAgents } from "./models.ts";
import { outcomes } from "./usage.ts";
const { hub, sql } = await openWorld();

test("an older exact name ranks first across pages, and files, branches, numbers and tasks are searchable", async () => {
  const { project, owner, organizationId, agentId } = await addOrganization(hub);
  const first = await startJob(hub, owner, {
    projectId: project.id,
    title: "Refunds",
    task: "Handle interest of 30.00",
  });
  await hub.db
    .update(change)
    .set({ number: 721, files: ["src/ledger/refunds.ts"] })
    .where(eq(change.jobId, first.job.id));
  await sql`insert into job(id,organization_id,project_id,number,title,task,source_kind,agent_id,base_branch,branch,state)
 select 'search'||i,${organizationId},${project.id},i,'Change PAY-1','Pay','person',${agentId},'main','shift/pay-'||i,'completed' from generate_series(2,201)i`;
  await sql`insert into change(job_id,organization_id,project_id,branch) select id,organization_id,project_id,branch from job where organization_id=${organizationId} and number>1`;
  await sql`insert into job_change(job_id,organization_id,attempt_id,base,head,files,truncated)
  values(${first.job.id},${organizationId},'test','base','head','[{"path":"local/credits.ts","previousPath":"previous/entries.ts","patch":"outsideindex"}]',false)`;
  expect((await listJobs(hub, owner, { search: "outsideindex" })).jobs).toEqual([]);
  const page = await listJobs(hub, owner, { search: "pay-1", limit: 1 });
  expect(page.jobs[0]?.id).toBe(first.job.id);
  expect((await listJobs(hub, owner, { search: "PAY-1", before: page.next! })).jobs).toHaveLength(
    50,
  );
  for (const search of [
    "30.00",
    "src/ledger/refunds.ts",
    "local/credits",
    "previous/entries",
    "interest",
    "#721",
    first.job.branch,
  ])
    expect((await listJobs(hub, owner, { search })).jobs.map((j) => j.id)).toEqual([first.job.id]);
  expect(
    (await listJobs(hub, (await addOrganization(hub)).owner, { search: "interest" })).jobs,
  ).toEqual([]);
});

test("attention counts each job once before paging and only the requester can dismiss a generation", async () => {
  const { owner, organizationId, project } = await addOrganization(hub);
  const colleague = await addMember(hub, organizationId, "member");
  const create = async () =>
    (await startJob(hub, owner, { projectId: project.id, title: "One", task: "Task" })).job;
  const a = await create(),
    b = await create(),
    c = await create();
  await sql`update job set state='failed',cause='setup',generation=1,created_at=now()-interval '2 days' where id in (${a.id},${b.id})`;
  await hub.db.update(job).set({ state: "waiting" }).where(eq(job.id, c.id));
  for (const id of ["x", "y"])
    await hub.db.insert(jobRequest).values({
      id,
      organizationId,
      jobId: c.id,
      generation: 0,
      externalId: id,
      kind: "question",
      title: "Which?",
      options: [],
    });
  const service = {
    kind: "service",
    name: "CI",
    organizationId,
    token: { id: "ci", scopes: ["jobs:read"], projectIds: [project.id] },
  } as const;
  expect((await attention(hub, service)).items).toMatchObject([
    { action: "needs_person", request: { jobId: c.id } },
  ]);
  expect(
    (await attention(hub, { ...service, token: { ...service.token, projectIds: [] } })).total,
  ).toBe(0);
  const first = await attention(hub, owner, { limit: 1 });
  expect(first).toMatchObject({
    total: 3,
    counts: { failed: 2, question: 1, message: 0 },
    causes: [{ cause: "setup", count: 2 }],
  });
  expect((await attention(hub, owner, { cursor: first.next! })).items).toHaveLength(2);
  expect((await attention(hub, colleague)).items).toMatchObject([{ request: { jobId: c.id } }]);
  expect((await attention(hub, colleague, { mine: true })).total).toBe(0);
  expect((await attention(hub, await addMember(hub, organizationId, "viewer"))).total).toBe(0);
  await expect(dismissJob(hub, colleague, a.id, 1, true)).rejects.toMatchObject({
    kind: "not_found",
  });
  await dismissJob(hub, owner, a.id, 1, true);
  expect((await attention(hub, owner)).total).toBe(2);
  await dismissJob(hub, owner, a.id, 1, false);
  expect((await attention(hub, owner)).total).toBe(3);
  await hub.db.update(job).set({ generation: 2 }).where(eq(job.id, a.id));
  await expect(dismissJob(hub, owner, a.id, 1, true)).rejects.toMatchObject({
    kind: "not_found",
  });
  await hub.db.update(change).set({ state: "merged" }).where(eq(change.jobId, a.id));
  const since = new Date(Date.now() - 60000).toISOString();
  expect(await summary(hub, owner, { since })).toMatchObject({
    failed: { setup: 2 },
    merged: 1,
    waiting: 1,
  });
  expect(await summary(hub, colleague, { since, mine: true })).toMatchObject({
    failed: {},
    merged: 0,
    waiting: 0,
  });
  const got = await outcomes(hub, owner, {});
  expect(got.projects[0]).toMatchObject({ jobs: 3, merged: 1 });
  expect(got.people.reduce((sum, r) => sum + r.jobs, 0)).toBe(3);
  expect(got.people.reduce((sum, r) => sum + r.merged, 0)).toBe(1);
});

test("a machine refusing work agrees with the picker and queue, then recovers", async () => {
  const { owner, project, poolId } = await addOrganization(hub);
  const { node } = await addNode(hub, owner, poolId);
  const { job } = await startJob(hub, owner, {
    projectId: project.id,
    title: "Ready",
    task: "Run",
  });
  const beat = { machine: node.machine, attempts: [], lastError: null };
  const lastError = { message: "Docker is down.\ntrace", at: new Date().toISOString() };
  await heartbeat(hub, node, { ...beat, refusing: true, lastError });
  expect((await attention(hub, owner)).outages).toMatchObject([
    { id: node.id, text: expect.stringMatching(/Docker is down\.$/) },
  ]);
  expect((await listAgents(hub, owner, false, project.id))[0]?.wait?.on).toBe("machine");
  expect((await readJob(hub, owner, job.id)).wait?.on).toBe("machine");
  expect(await claim(hub, node)).toBeNull();
  await heartbeat(hub, node, beat);
  expect((await listAgents(hub, owner, false, project.id))[0]?.wait).toBeNull();
  expect((await claim(hub, node))?.job.id).toBe(job.id);
});

test("an offline machine is said to be covered only while another one can take all its jobs", async () => {
  const { owner, poolId, project } = await addOrganization(hub);
  const { node } = await addNode(hub, owner, poolId);
  await hub.db
    .update(machine)
    .set({ lastSeenAt: new Date(Date.now() - 600_000) })
    .where(eq(machine.id, node.id));
  const said = async () => {
    const { outages } = await attention(hub, owner);
    expect(outages).toMatchObject([{ kind: "machine", id: node.id }]);
    return outages![0]!.text;
  };
  const alone = await said();
  const { node: other } = await addNode(hub, owner, poolId);
  const covered = await said();
  await startJob(hub, owner, { projectId: project.id, title: "Run", task: "Run" });
  await heartbeat(hub, other, {
    machine: { ...other.machine, slots: 1 },
    attempts: [],
    lastError: null,
  });
  expect(await claim(hub, other)).not.toBeNull();
  expect(await said()).toBe(alone);
  expect(covered).not.toBe(alone);
  await hub.db
    .update(machine)
    .set({ machine: { ...other.machine, harnesses: [] } })
    .where(eq(machine.id, other.id));
  expect(await said()).toBe(alone);
  await hub.db
    .update(machine)
    .set({ machine: other.machine, state: "draining" })
    .where(eq(machine.id, other.id));
  expect(await said()).toBe(alone);
});

test("ready changes go to mergers, red checks to people who can send them back", async () => {
  const { project, owner, organizationId } = await addOrganization(hub, {
    policy: { mergeBy: "shift" },
  });
  const developer = await addMember(hub, organizationId, "member");
  const { job: created } = await startJob(hub, developer, {
    projectId: project.id,
    title: "Change",
    task: "Change",
  });
  await sql`update job set state='completed' where id=${created.id}`;
  await sql`update change set state='open',head_sha=repeat('a',40),number=22,observed_at=now() where job_id=${created.id}`;
  expect((await attention(hub, owner)).items).toMatchObject([{ kind: "change_ready" }]);
  expect((await attention(hub, developer)).total).toBe(0);
  await sql`update change set merge_issue='Conflict' where job_id=${created.id}`;
  expect((await attention(hub, developer)).items).toMatchObject([
    { kind: "change_blocked", action: "send_back" },
  ]);
  await sql`update change set state='none',merge_issue=null,problem='Could not publish' where job_id=${created.id}`;
  expect((await attention(hub, developer)).items).toMatchObject([
    { kind: "change_blocked", cause: "host" },
  ]);
});

test("without a code host, a finished change waits for its requester until they clear it", async () => {
  const { project, owner, organizationId, poolId } = await addOrganization(hub);
  const colleague = await addMember(hub, organizationId, "admin");
  const { job: made } = await startJob(hub, owner, {
    projectId: project.id,
    title: "Change",
    task: "Change",
  });
  await sql`update project set connection_id=null where id=${project.id}`;
  await sql`update job set state='completed',generation=1 where id=${made.id}`;
  await sql`update change set state='pushed',head_sha=repeat('a',40),files='["a.ts"]' where job_id=${made.id}`;
  expect((await attention(hub, owner)).items).toMatchObject([
    { kind: "change_ready", action: "take" },
  ]);
  expect((await attention(hub, colleague)).total).toBe(0);
  await expect(dismissJob(hub, colleague, made.id, 1, true)).rejects.toMatchObject({
    kind: "not_found",
  });
  await dismissJob(hub, owner, made.id, 1, true);
  expect((await attention(hub, owner)).total).toBe(0);
  await dismissJob(hub, owner, made.id, 1, false);
  expect((await attention(hub, owner)).total).toBe(1);
  // New work on it is a new thing to take.
  await dismissJob(hub, owner, made.id, 1, true);
  await sql`update job set generation=2 where id=${made.id}`;
  expect((await attention(hub, owner)).total).toBe(1);
  expect((await attention(hub, owner)).items[0]).toMatchObject({ reason: null });
  // Unless the agent only answered.
  const { node: on } = await addNode(hub, owner, poolId);
  await sql`insert into attempt (id,organization_id,job_id,generation,machine_id,state,reason,publication,lease_hash,lease_expires_at,deadline,input_cursor,prompted,input_acked)
    values ('answered',${organizationId},${made.id},2,${on.id},'completed','follow_up','unchanged','x',now(),now(),0,0,0)`;
  expect((await attention(hub, owner)).items[0]).toMatchObject({ reason: "No new commit" });
});

test("a service sees its own failed job in attention", async () => {
  const { owner, organizationId, project } = await addOrganization(hub);
  const { id, scopes, projectIds } = await createToken(hub, owner, {
    service: true,
    scopes: ["jobs:write"],
    projectIds: [project.id],
    name: "CI",
  });
  const service = {
    kind: "service",
    name: "CI",
    organizationId,
    token: { id, scopes, projectIds },
  } as const;
  const { job: started } = await startJob(hub, service, {
    projectId: project.id,
    title: "CI",
    task: "Test",
  });
  await sql`update job set state='failed',cause='setup',generation=1 where id=${started.id}`;
  expect((await attention(hub, service, { mine: true })).items).toMatchObject([
    { action: "retry", job: { id: started.id } },
  ]);
});

test("only managers see a missing, late or failed nightly backup until it recovers", async () => {
  const { owner, organizationId } = await addOrganization(hub);
  const member = await addMember(hub, organizationId, "member");
  const lines = async (person = owner) => (await attention(hub, person)).outages;
  expect(await lines()).toEqual([]);
  await sql`insert into worker_pass (id,at) values ('backup-start',now()-interval '49 hours')`;
  expect(await lines()).toMatchObject([{ id: "backup" }]);
  expect(await lines(member)).toEqual([]);
  await sql`insert into worker_pass (id,at) values ('backup',now()-interval '49 hours')`;
  expect(await lines()).toMatchObject([{ id: "backup" }]);
  await sql`update worker_pass set at=now()-interval '47 hours' where id='backup'`;
  expect(await lines()).toEqual([]);
  await sql`insert into worker_pass (id) values ('backup-failed')`;
  expect(await lines()).toMatchObject([{ id: "backup" }]);
  await sql`delete from worker_pass where id like 'backup%'`;
});

test("whoever manages the organization sees what failed for others, by cause, and nobody waits for them", async () => {
  const { owner, organizationId, project } = await addOrganization(hub);
  const admin = await addMember(hub, organizationId, "admin");
  const member = await addMember(hub, organizationId, "member");
  const fail = async (cause: string, ago = "1 minute") => {
    const { job } = await startJob(hub, member, {
      projectId: project.id,
      title: cause,
      task: "Run",
    });
    await sql`update job set state='failed',generation=1,cause=${cause} where id=${job.id}`;
    await sql`update job set state_since=now()-${ago}::interval where id=${job.id}`;
    return job.id;
  };
  await fail("setup", "2 days");
  for (let i = 0; i < 4; i++) await fail("setup");
  const agent = await fail("agent");
  const seen = await attention(hub, admin);
  expect(seen).toMatchObject({ total: 0, counts: { failed: 0 } });
  expect(seen.others!.map((g) => [g.cause, g.count, g.jobs.length])).toEqual([
    ["setup", 4, 3],
    ["agent", 1, 1],
  ]);
  expect((await attention(hub, admin, { mine: true })).others).toBeUndefined();
  // Their own stay theirs, and what its requester has settled is no news.
  expect(await attention(hub, member)).toMatchObject({ counts: { failed: 6 }, others: [] });
  await sql`update job set dismissed_generation=1 where id=${agent}`;
  expect((await attention(hub, admin)).others).toHaveLength(1);
  await sql`update project set visibility='private' where id=${project.id}`;
  expect((await attention(hub, admin)).others).toEqual([]);
  expect((await attention(hub, owner)).others).toHaveLength(1);
});

test("a dead channel, a failing audit webhook and failed deliveries stand on the administrators' Work", async () => {
  const { owner, organizationId } = await addOrganization(hub);
  const member = await addMember(hub, organizationId, "member");
  await sql`insert into secret(id,organization_id,purpose,ciphertext) values('dead',${organizationId},'x','x')`;
  await sql`insert into notification(id,organization_id,method,fingerprint,secret_id,preferences,problem)
    values('dead',${organizationId},'slack','dead','dead','{"kinds":[]}','Gone.')`;
  await sql`insert into audit_webhook(organization_id,secret_id,url,delivered_seq,failing_since)
    values(${organizationId},'dead','https://audit.test',0,now())`;
  await sql`insert into outbox(id,organization_id,kind,key,payload,state) values
    ('merge',${organizationId},'change.merge','merge','{}','failed'),
    ('told',${organizationId},'notify','told','{}','failed')`;
  expect((await attention(hub, owner)).outages).toMatchObject([
    { kind: "channel", id: "dead" },
    { kind: "audit" },
    { kind: "deliveries", text: expect.stringMatching(/^1,/) },
  ]);
  expect((await attention(hub, member)).outages).toEqual([]);
});
