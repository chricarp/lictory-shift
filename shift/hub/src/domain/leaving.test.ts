import { organizationCapabilities } from "@lictory/shift-contracts";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { listAudit } from "../auth/audit.ts";
import { createToken } from "../auth/tokens.ts";
import { auditEntry, modelConnection, secret, trigger } from "../db/schema.ts";
import { apiOf } from "../gateway/test/attempt.ts";
import { addMember, addOrganization, machine, openWorld } from "../test/world.ts";
import { can, loadPerson } from "./access.ts";
import { hash, newId } from "./core.ts";
import { createEnrollment, enroll } from "./fleet.ts";
import { changeMember, members, setAuditReader } from "./organizations.ts";

const { hub, app } = await openWorld();
const all = { limit: 10 };

/** An administrator who made one of everything that works without them. */
async function setup() {
  const { organizationId, owner, project, profileId, poolId } = await addOrganization(hub);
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
    profileId,
    name: "ci",
    template: "Fix it",
    secretEnv: "SHIFT_TRIGGER_CI",
    secretHash: hash("known to Ada"),
    secretBy: admin.userId,
    enabled: true,
  });
  const own = await apiOf(hub, admin)("POST", "/model-connections", {
    name: "Ada's own",
    provider: "harness-login",
    baseUrl: null,
    harness: "claude",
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
