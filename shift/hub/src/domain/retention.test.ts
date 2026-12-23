import { randomBytes } from "node:crypto";
import { eq, is, sql } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { expect, test } from "vitest";
import { verifyAudit } from "../auth/audit.ts";
import * as schema from "../db/schema.ts";
import {
  auditEntry,
  change,
  gatewayKey,
  job,
  jobEvent,
  jobInput,
  jobSession,
  jobWork,
  outbox,
  usageTotal,
} from "../db/schema.ts";
import { addModel, addShop, runJob } from "../gateway/test/attempt.ts";
import { addMember, openWorld } from "../test/world.ts";
import { newId } from "./core.ts";
import { addFile, readFile } from "./files.ts";
import { cancelJob, messageJob, startJob } from "./jobs.ts";
import { setProjectArchived } from "./projects.ts";
import { cleanUp, deleteProject, expireDetails } from "./retention.ts";
import {
  purposes,
  readSecret,
  rotateSecrets,
  seal,
  sealed,
  storeSecret,
  unseal,
} from "./secrets.ts";
import { updateSettings } from "./settings.ts";
import { readJob } from "./views.ts";

const { hub } = await openWorld();

/** A canceled job with a transcript, as if it ended so many days ago. */
async function ended(shop: Awaited<ReturnType<typeof addShop>>, days: number) {
  const { profileId } = await addModel(hub, shop, "https://models.example.test");
  const { job: row } = await runJob(hub, shop, profileId);
  await messageJob(hub, shop.owner, row.id, "The customer is called Miller.");
  await cancelJob(hub, shop.owner, row.id);
  await hub.db.execute(
    sql`update job set ended_at = now() - make_interval(days => ${days}) where id = ${row.id}`,
  );
  await hub.db.execute(
    sql`update attempt set state = 'canceled', ended_at = now() - make_interval(days => ${days}) where job_id = ${row.id}`,
  );
  return row.id;
}
const count = async (table: typeof jobEvent | typeof jobInput, id: string) =>
  hub.db.$count(table, eq(table.jobId, id));

test("what was said goes after the organization's own time, and the job and who decided stay", async () => {
  const [shop, patient] = [await addShop(hub), await addShop(hub)];
  await updateSettings(hub, shop.owner, { retentionDays: 30 });
  const [old, recent, theirs] = [
    await ended(shop, 31),
    await ended(shop, 29),
    await ended(patient, 31),
  ];
  const { job: running } = await startJob(hub, shop.owner, {
    projectId: shop.project.id,
    title: "Still going",
    task: "Something",
  });
  expect(await expireDetails(hub, 1)).toBe(1);
  expect(await expireDetails(hub, 1)).toBe(0);
  expect(await count(jobEvent, old)).toBe(0);
  expect(await count(jobInput, old)).toBe(0);
  for (const id of [recent, theirs]) expect(await count(jobInput, id)).toBeGreaterThan(0);
  const [row] = await hub.db.select().from(job).where(eq(job.id, old));
  expect(row).toMatchObject({ state: "canceled", title: expect.any(String), task: "" });
  const kept = await readJob(hub, shop.owner, old);
  expect(kept.state).toBe("canceled");
  expect(kept.detailsRemovedAt).not.toBeNull();
  expect((await readJob(hub, shop.owner, running.id)).state).toBe("queued");
  const log = await hub.db
    .select()
    .from(auditEntry)
    .where(sql`${auditEntry.target}->>'id' = ${old}`);
  expect(log.map((e) => e.action)).toContain("job.cancel");
});

test("dead keys and settled work go, live ones stay", async () => {
  const shop = await addShop(hub);
  const { profileId } = await addModel(hub, shop, "https://models.example.test");
  await ended(shop, 2);
  const live = await runJob(hub, shop, profileId);
  const effect = (state: "done" | "queued") => ({
    id: newId("out"),
    organizationId: shop.organizationId,
    kind: "test",
    key: newId("key"),
    payload: {},
    state,
    runAt: new Date(Date.now() - 8 * 86_400_000),
  });
  await hub.db.insert(outbox).values([effect("done"), effect("queued")]);
  await cleanUp(hub);
  const keys = await hub.db
    .select({ attemptId: gatewayKey.attemptId })
    .from(gatewayKey)
    .where(eq(gatewayKey.organizationId, shop.organizationId));
  expect(keys).toEqual([{ attemptId: live.assignment!.attemptId }]);
  const left = await hub.db.select().from(outbox).where(eq(outbox.kind, "test"));
  expect(left.map((o) => o.state)).toEqual(["queued"]);
});

test("a deleted project takes its jobs with it and leaves the log and the costs", async () => {
  const shop = await addShop(hub);
  const id = await ended(shop, 1);
  await hub.db
    .execute(sql`insert into usage_total (organization_id, project_id, day, profile_id, input_tokens,
    cached_input_tokens, cache_write_tokens, output_tokens, cost_micro_usd, calls, unpriced, estimated)
    values (${shop.organizationId}, ${shop.project.id}, now(), 'p', 1, 0, 0, 1, 5, 1, 0, 0)`);
  const remove = (who = shop.owner) => deleteProject(hub, who, shop.project.id);
  await expect(remove()).rejects.toMatchObject({ kind: "conflict" });
  const { job: open } = await startJob(hub, shop.owner, {
    projectId: shop.project.id,
    title: "Open",
    task: "x",
  });
  await setProjectArchived(hub, shop.owner, shop.project.id, true);
  await expect(remove()).rejects.toMatchObject({ kind: "conflict" });
  await cancelJob(hub, shop.owner, open.id);
  const member = await addMember(hub, shop.organizationId, "member");
  await expect(remove(member)).rejects.toMatchObject({ kind: "forbidden" });
  await expect(remove((await addShop(hub)).owner)).rejects.toMatchObject({ kind: "not_found" });
  await remove();
  expect(await hub.db.$count(job, eq(job.projectId, shop.project.id))).toBe(0);
  expect(await hub.db.$count(change, eq(change.projectId, shop.project.id))).toBe(0);
  expect(await count(jobEvent, id)).toBe(0);
  expect(await hub.db.$count(usageTotal, eq(usageTotal.projectId, shop.project.id))).toBe(1);
  const log = await hub.db
    .select()
    .from(auditEntry)
    .where(sql`${auditEntry.target}->>'id' = ${shop.project.id}`);
  expect(log.map((e) => e.action)).toContain("project.delete");
  for (const { broken } of await verifyAudit(hub.db)) expect(broken).toBeNull();
});

test("a new key takes over while the old one still reads, and nothing is left behind", async () => {
  const shop = await addShop(hub);
  const { organizationId } = shop;
  const key = () => randomBytes(32).toString("hex");
  const before = hub.config;
  const id = await storeSecret(hub.db, before, organizationId, "test", "a credential");
  const { job: open } = await startJob(hub, shop.owner, {
    projectId: shop.project.id,
    title: "Open",
    task: "x",
  });
  const file = await addFile(hub, shop.owner, open.id, "notes.txt", Buffer.from("an attachment"));
  const talk = Buffer.from("a conversation");
  const kept = { jobId: open.id, organizationId, attemptId: "att", profileId: "prof", inputSeq: 0 };
  const talked = seal(before, organizationId, open.id, purposes.session, talk);
  await hub.db.insert(jobSession).values({ ...kept, archive: talked });
  const both = {
    SHIFT_ENCRYPTION_KEY: key(),
    SHIFT_ENCRYPTION_KEY_OLD: before.SHIFT_ENCRYPTION_KEY,
  };
  const read = (keys: Parameters<typeof readSecret>[1]) =>
    readSecret(hub.db, keys, organizationId, "test", id);
  expect(await read(both)).toBe("a credential");
  const [secrets, files, talks] = await Promise.all(
    sealed.map(({ table }) => hub.db.$count(table)),
  );
  const only = { SHIFT_ENCRYPTION_KEY: both.SHIFT_ENCRYPTION_KEY };
  const all = secrets! + files! + talks!;
  // Without the old key nothing changes, and nobody is told it could go.
  expect(await rotateSecrets(hub.db, only)).toEqual({ rotated: 0, left: 0, lost: all });
  expect(await rotateSecrets(hub.db, both)).toEqual({ rotated: all, left: 0, lost: 0 });
  // A hub that still has the old key goes on writing with it.
  await hub.db.update(jobSession).set({ archive: talked }).where(eq(jobSession.jobId, open.id));
  expect(await rotateSecrets(hub.db, both)).toEqual({ rotated: 1, left: 0, lost: 0 });
  expect(await rotateSecrets(hub.db, both)).toEqual({ rotated: 0, left: 0, lost: 0 });
  expect(await read(only)).toBe("a credential");
  const after = { ...hub, config: { ...hub.config, ...only } };
  expect((await readFile(after, shop.owner, open.id, file.id)).content.toString()).toBe(
    "an attachment",
  );
  const [again] = await hub.db.select().from(jobSession).where(eq(jobSession.jobId, open.id));
  expect(unseal(only, organizationId, open.id, purposes.session, again!.archive)).toEqual(talk);
  await expect(read(before)).rejects.toThrow("SHIFT_ENCRYPTION_KEY_OLD");
  // Nobody else's row, organization or purpose opens it.
  await expect(readSecret(hub.db, both, organizationId, "other", id)).rejects.toThrow();
});

test("a new key reaches every column that is encrypted", () => {
  const binary = Object.values(schema)
    .filter((t) => is(t, PgTable))
    .flatMap((t) => getTableConfig(t).columns)
    .filter((c) => c.getSQLType() === "bytea");
  // Commits the code host did not take are kept as they are, like transcripts.
  expect(new Set(binary)).toEqual(new Set([...sealed.map((s) => s.column), jobWork.bundle]));
});
