import { organizationCapabilities } from "@lictory/shift-contracts";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { listAudit } from "../auth/audit.ts";
import { createToken } from "../auth/tokens.ts";
import {
  auditEntry,
  job,
  modelConnection,
  project,
  projectMember,
  secret,
  trigger,
} from "../db/schema.ts";
import { apiOf } from "../gateway/test/attempt.ts";
import { addMember, addNode, addOrganization, machine, openWorld } from "../test/world.ts";
import { can, loadPerson, type Person } from "./access.ts";
import { hash, newId } from "./core.ts";
import { createEnrollment, enroll } from "./fleet.ts";
import { retryJob, startJob } from "./jobs.ts";
import { claim, readInputs, started } from "./leases.ts";
import { changeMember, members, setAuditReader } from "./organizations.ts";

const { hub, app } = await openWorld();
const all = { limit: 10 };

/** An administrator who made one of everything that works without them. */
async function setup() {
  const { organizationId, owner, project, agentId, poolId } = await addOrganization(hub);
  const admin = await addMember(hub, organizationId, "admin", "Ada");
  const service = await createToken(hub, admin, {
    name: "Deploys",
    scopes: ["jobs:read"],
    service: true,
    projectIds: [project.id],
  });
  const triggerId = newId("trg");
  await hub.db.insert(trigger).values({
    id: triggerId,
    organizationId,
    projectId: project.id,
    agentId,
    name: "ci",
    template: "Fix it",
    secretHash: hash("known to Ada"),
    secretBy: admin.userId,
    enabled: true,
  });
  const own = await apiOf(hub, admin)("POST", "/model-connections", {
    name: "Ada's own",
    provider: "coding-tool-login",
    baseUrl: null,
    codingTool: "claude",
    credentialKind: "person",
    secret: "synthetic",
    models: [],
  });
  expect(own.status).toBe(201);
  const join = await createEnrollment(hub, admin, poolId);
  const works = async () =>
    (await app.request("/api/v1/jobs", { headers: { authorization: `Bearer ${service.token}` } }))
      .status === 200;
  const enabled = async () =>
    (await hub.db.select().from(trigger).where(eq(trigger.id, triggerId)))[0]!.enabled;
  return { organizationId, owner, admin, join, works, enabled };
}
const removal = async (organizationId: string) =>
  (
    await hub.db
      .select({ data: auditEntry.data })
      .from(auditEntry)
      .where(
        and(eq(auditEntry.organizationId, organizationId), eq(auditEntry.action, "member.remove")),
      )
  )[0]!.data;

test("what somebody made for others ends with them, and so does their own model credential", async () => {
  const { organizationId, owner, admin, join, works, enabled } = await setup();
  const listed = (await members(hub, owner)).find((m) => m.id === admin.userId)!;
  expect(listed.made.map((m) => m.name)).toEqual(["Deploys", "ci"]);
  expect(await works()).toBe(true);

  await changeMember(hub, owner, admin.userId, null);
  expect(await works()).toBe(false);
  expect(await enabled()).toBe(false);
  await expect(enroll(hub, { token: join.token, name: "late", machine })).rejects.toThrow();
  const [left] = await hub.db
    .select()
    .from(modelConnection)
    .where(eq(modelConnection.ownerUserId, admin.userId));
  expect(left).toMatchObject({ secretId: null, removedAt: expect.any(Date) });
  expect(
    await hub.db.select().from(secret).where(eq(secret.organizationId, organizationId)),
  ).toEqual([]);
  expect(await removal(organizationId)).toMatchObject({ ended: ["token Deploys", "trigger ci"] });
});

test("what their agents still do stops with them, and somebody else retries it", async () => {
  const { organizationId, owner, agentId, project, poolId } = await addOrganization(hub);
  const ada = await addMember(hub, organizationId, "member", "Ada");
  const { node } = await addNode(hub, owner, poolId);
  const begin = async (by: Person) => {
    const input = { projectId: project.id, agentId, title: "Rounding", task: "Fix it" };
    return (await startJob(hub, by, input)).job;
  };
  const running = await begin(ada);
  const work = (await claim(hub, node))!;
  await started(hub, node, work.attemptId, {
    leaseToken: work.leaseToken,
    baseSha: "a".repeat(40),
  });
  const queued = await begin(ada);
  const others = await begin(owner);
  expect((await members(hub, owner)).map((m) => [m.name, m.openJobs])).toEqual([
    ["Ada", 2],
    ["Olivia Owner", 1],
  ]);

  await changeMember(hub, owner, ada.userId, null);
  const states = Object.fromEntries(
    (await hub.db.select().from(job).where(eq(job.organizationId, organizationId))).map((j) => [
      j.id,
      j.state,
    ]),
  );
  expect(states).toEqual({
    [running.id]: "canceled",
    [queued.id]: "canceled",
    [others.id]: "queued",
  });
  // The machine is told to stop, and still may save.
  const { inputs } = await readInputs(hub, node, work.attemptId, work.leaseToken, work.inputCursor);
  expect(inputs.at(-1)).toMatchObject({ kind: "stop" });
  expect(await removal(organizationId)).toMatchObject({ jobs: 2 });

  await retryJob(hub, owner, running.id);
  const [taken] = await hub.db.select().from(job).where(eq(job.id, running.id));
  expect(taken).toMatchObject({ state: "queued", requestedBy: owner.userId });
});

test("kept, it works on and somebody else answers for it", async () => {
  const { organizationId, owner, admin, works, enabled } = await setup();
  await changeMember(hub, owner, admin.userId, null, true);
  expect(await works()).toBe(true);
  expect(await enabled()).toBe(true);
  expect(await removal(organizationId)).toMatchObject({ kept: ["token Deploys", "trigger ci"] });
  const mine = (await members(hub, owner)).find((m) => m.id === owner.userId)!;
  expect(mine.made.map((m) => m.name)).toEqual(["Deploys", "ci"]);
});

test("an auditor reads the audit log without an administrator's rights", async () => {
  const { organizationId, owner } = await addOrganization(hub);
  const viewer = await addMember(hub, organizationId, "viewer");
  await expect(listAudit(hub, viewer, all)).rejects.toMatchObject({ kind: "forbidden" });
  await expect(setAuditReader(hub, viewer, viewer.userId, true)).rejects.toMatchObject({
    kind: "forbidden",
  });

  await setAuditReader(hub, owner, viewer.userId, true);
  const auditor = (await loadPerson(hub.db, organizationId, viewer.userId))!;
  expect((await listAudit(hub, auditor, all)).entries[0]).toMatchObject({ action: "member.audit" });
  expect(organizationCapabilities.filter((c) => can(auditor, c))).toEqual(["readAudit"]);

  await setAuditReader(hub, owner, viewer.userId, false);
  const again = (await loadPerson(hub.db, organizationId, viewer.userId))!;
  await expect(listAudit(hub, again, all)).rejects.toMatchObject({ kind: "forbidden" });
});

test("the list of people names the projects they were added to, except those its reader may not see", async () => {
  const { organizationId, owner, project: open } = await addOrganization(hub);
  const admin = await addMember(hub, organizationId, "admin");
  const [row] = await hub.db.select().from(project).where(eq(project.id, open.id));
  await hub.db
    .insert(project)
    .values({ ...row!, id: "hidden", key: "HID", name: "Hidden", visibility: "private" });
  await hub.db
    .insert(projectMember)
    .values({ projectId: "hidden", userId: owner.userId, role: "developer" });
  const seen = async (by: typeof owner) =>
    (await members(hub, by)).find((m) => m.id === owner.userId)!.projects.map((p) => p.name);
  expect(await seen(owner)).toEqual(["Hidden", open.name]);
  expect(await seen(admin)).toEqual([open.name]);
});
