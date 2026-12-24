import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import {
  account,
  member,
  organization,
  session,
  twoFactor,
  user,
  verification,
} from "../db/auth-schema.ts";
import {
  accessLink,
  attempt,
  auditEntry,
  authLimit,
  enrollmentToken,
  federatedIdentity,
  gatewayKey,
  job,
  jobChange,
  jobEvent,
  jobFile,
  jobInput,
  jobRequest,
  jobSession,
  jobWork,
  lictorySession,
  machineOutage,
  notification,
  outbox,
  pool,
  projectSecret,
  project,
  secret,
  usageRecord,
  webhookDelivery,
} from "../db/schema.ts";
import { liveAttemptStates } from "@lictory/shift-contracts";
import { actor, refresh, requireCan, type Principal } from "./access.ts";
import { notFound, ShiftError, write, type Actor, type Hub } from "./core.ts";
import { secretsMadeBy } from "./leaving.ts";
import { lockOrganization } from "./organizations.ts";
import { manageProject } from "./projects.ts";
import { organizationRules } from "./settings.ts";

const system: Actor = { kind: "system", id: "shift", name: "Shift" };

/**
 * Removes what people and agents wrote in jobs that ended longer ago than the organization keeps it.
 * The job, its result, its evidence and who decided stay.
 */
export async function expireDetails(hub: Hub, batch = 200): Promise<number> {
  let removed = 0;
  for (const { id: organizationId } of await hub.db
    .select({ id: organization.id })
    .from(organization)) {
    const { retentionDays } = await organizationRules(hub.db, organizationId);
    const cutoff = sql`now() - make_interval(days => ${retentionDays})`;
    const due = and(
      eq(job.organizationId, organizationId),
      lt(job.endedAt, cutoff),
      // Somebody may have sent the agent back since.
      or(isNull(job.detailsRemovedAt), lt(job.detailsRemovedAt, job.endedAt)),
    );
    let jobs = 0;
    for (;;) {
      const rows = await hub.db.select({ id: job.id }).from(job).where(due).limit(batch);
      for (const { id } of rows)
        await write(hub, organizationId, async ({ tx }) => {
          const [still] = await tx
            .select({ id: job.id })
            .from(job)
            .where(and(due, eq(job.id, id)))
            .for("update");
          if (!still) return;
          for (const table of [jobEvent, jobFile, jobInput, jobRequest, jobSession, jobWork])
            await tx
              .delete(table)
              .where(and(eq(table.organizationId, organizationId), eq(table.jobId, id)));
          await tx
            .update(jobChange)
            .set({
              patch: null,
              files: sql`(select coalesce(jsonb_agg(f || '{"patch": null}'), '[]') from jsonb_array_elements(${jobChange.files}) f)`,
            })
            .where(and(eq(jobChange.organizationId, organizationId), eq(jobChange.jobId, id)));
          await tx
            .update(job)
            .set({ task: "", handoff: null, detailsRemovedAt: sql`now()` })
            .where(and(eq(job.organizationId, organizationId), eq(job.id, id)));
        });
      jobs += rows.length;
      if (rows.length < batch) break;
    }
    // Totals per day are kept apart from single calls.
    await inBatches(hub, usageRecord, usageRecord.id, () =>
      and(eq(usageRecord.organizationId, organizationId), lt(usageRecord.at, cutoff)),
    );
    if (jobs)
      await write(hub, organizationId, (w) =>
        w.audit(
          system,
          "retention.expire",
          { kind: "organization", id: organizationId },
          { jobs, days: retentionDays },
        ),
      );
    removed += jobs;
  }
  return removed;
}

/** Deletes in small steps, so nothing waits long for a lock. */
async function inBatches(
  hub: Hub,
  table: typeof outbox | typeof usageRecord,
  id: typeof outbox.id | typeof usageRecord.id,
  where: () => SQL | undefined,
) {
  for (;;) {
    const gone = await hub.db.execute(
      sql`delete from ${table} where ${id} in (select ${id} from ${table} where ${where()} limit 2000)`,
    );
    if (gone.count < 2000) return;
  }
}

/** Removes what no longer serves anybody: dead keys, links and sessions, settled work, old receipts. */
export async function cleanUp({ db, ...hub }: Hub): Promise<void> {
  const ago = (days: number) => sql`now() - make_interval(days => ${days})`;
  const past = sql`(now() at time zone 'utc')`;
  await inBatches({ db, ...hub }, outbox, outbox.id, () =>
    or(
      and(inArray(outbox.state, ["done", "dismissed"]), lt(outbox.runAt, ago(7))),
      and(eq(outbox.state, "failed"), lt(outbox.runAt, ago(30))),
    ),
  );
  await db.delete(webhookDelivery).where(lt(webhookDelivery.receivedAt, ago(30)));
  await db.delete(machineOutage).where(lt(machineOutage.to, ago(30)));
  await db.delete(gatewayKey).where(
    inArray(
      gatewayKey.attemptId,
      db
        .select({ id: attempt.id })
        .from(attempt)
        .where(
          and(
            notInArray(attempt.state, [...liveAttemptStates]),
            // Calls that were still open then have been settled since.
            lt(attempt.endedAt, ago(1)),
          ),
        ),
    ),
  );
  await db.delete(authLimit).where(lt(authLimit.expiresAt, sql`now()`));
  await db.delete(session).where(lt(session.expiresAt, past));
  await db.delete(verification).where(lt(verification.expiresAt, past));
  await db.delete(accessLink).where(lt(accessLink.expiresAt, ago(1)));
  await db.delete(enrollmentToken).where(lt(enrollmentToken.expiresAt, ago(30)));
}

/** Deletes an archived project with its jobs, transcripts and evidence. The audit log and daily costs stay. */
export const deleteProject = (hub: Hub, principal: Principal, id: string) =>
  manageProject(hub, principal, id, async (w, row, by) => {
    const { tx, organizationId } = w;
    requireCan(await refresh(tx, principal), "manageOrganization");
    if (!row.archivedAt) throw new ShiftError("conflict", "Archive this project first.");
    if (row.lictoryConnectionId)
      throw new ShiftError("conflict", "Take its repository off Lictory's list in Settings first.");
    const jobs = await tx
      .select({ id: job.id, endedAt: job.endedAt })
      .from(job)
      .where(and(eq(job.organizationId, organizationId), eq(job.projectId, id)))
      .for("update");
    if (jobs.some((j) => !j.endedAt))
      throw new ShiftError(
        "conflict",
        "Cancel the jobs of this project that have not ended first.",
      );
    const mine = tx
      .select({ id: job.id })
      .from(job)
      .where(and(eq(job.organizationId, organizationId), eq(job.projectId, id)));
    const sessions = await tx
      .delete(lictorySession)
      .where(
        and(eq(lictorySession.organizationId, organizationId), inArray(lictorySession.jobId, mine)),
      )
      .returning({ lease: lictorySession.leaseId, git: lictorySession.gitId });
    const secrets = await tx
      .delete(projectSecret)
      .where(and(eq(projectSecret.organizationId, organizationId), eq(projectSecret.projectId, id)))
      .returning({ id: projectSecret.secretId });
    const channels = await tx
      .delete(notification)
      .where(and(eq(notification.organizationId, organizationId), eq(notification.projectId, id)))
      .returning({ id: notification.secretId });
    secrets.push(...channels);
    const dead = [...sessions.flatMap((s) => [s.lease, s.git]), ...secrets.map((s) => s.id)].filter(
      (s) => s !== null,
    );
    if (dead.length)
      await tx
        .delete(secret)
        .where(and(eq(secret.organizationId, organizationId), inArray(secret.id, dead)));
    await tx
      .delete(outbox)
      .where(
        and(
          eq(outbox.organizationId, organizationId),
          inArray(sql`${outbox.payload}->>'jobId'`, mine),
        ),
      );
    await tx
      .delete(usageRecord)
      .where(and(eq(usageRecord.organizationId, organizationId), eq(usageRecord.projectId, id)));
    await tx
      .update(pool)
      .set({ projectIds: sql`${pool.projectIds} - ${id}::text` })
      .where(and(eq(pool.organizationId, organizationId), isNotNull(pool.projectIds)));
    await tx
      .delete(project)
      .where(and(eq(project.organizationId, organizationId), eq(project.id, id)));
    await w.audit(
      by,
      "project.delete",
      { kind: "project", id, name: row.name },
      { repository: row.repository, jobs: jobs.length },
    );
  });

const left = (organizationId: string, userId?: string) =>
  and(
    eq(federatedIdentity.organizationId, organizationId),
    eq(federatedIdentity.blocked, true),
    userId ? eq(federatedIdentity.userId, userId) : undefined,
    sql`not exists (select 1 from ${member} m where m.user_id = ${federatedIdentity.userId})`,
  );
/** People who were removed and whose name is still here. */
export async function formerMembers(hub: Hub, p: Principal) {
  requireCan(p, "manageMembers");
  const rows = await hub.db
    .select({ id: user.id, name: user.name, email: user.email })
    .from(federatedIdentity)
    .innerJoin(user, eq(user.id, federatedIdentity.userId))
    .where(left(p.organizationId))
    .orderBy(user.name);
  const ids = rows.map((r) => r.id);
  const made = await secretsMadeBy(hub.db, p.organizationId, ids);
  return rows.map((row) => ({ ...row, made: made.get(row.id) ?? [] }));
}
export const ERASED = "Former member";
/** Takes the name and address of somebody who left out of everything Shift keeps. */
export const erasePerson = (hub: Hub, p: Principal, userId: string): Promise<void> =>
  write(hub, p.organizationId, async (w) => {
    const { tx, organizationId } = w;
    await lockOrganization(w);
    const by = await refresh(tx, p);
    requireCan(by, "manageMembers");
    const [person] = await tx
      .select({ id: user.id, email: user.email })
      .from(federatedIdentity)
      .innerJoin(user, eq(user.id, federatedIdentity.userId))
      .where(left(organizationId, userId))
      .for("update", { of: user });
    if (!person) throw notFound("former member");
    if ((await secretsMadeBy(tx, organizationId, [userId])).size)
      throw new ShiftError("conflict", "Decide first about the tokens and triggers they left.");
    await tx
      .update(user)
      .set({
        name: ERASED,
        email: `${userId}@erased.invalid`,
        image: null,
        twoFactorEnabled: false,
      })
      .where(eq(user.id, userId));
    for (const table of [account, session, twoFactor])
      await tx.delete(table).where(eq(table.userId, userId));
    await tx.delete(federatedIdentity).where(left(organizationId, userId));
    await tx
      .delete(accessLink)
      .where(
        and(eq(accessLink.organizationId, organizationId), eq(accessLink.email, person.email)),
      );
    await tx
      .update(auditEntry)
      .set({ names: null })
      .where(
        and(
          eq(auditEntry.organizationId, organizationId),
          isNotNull(auditEntry.names),
          sql`(${auditEntry.actor}->>'id' = ${userId} or ${auditEntry.target}->>'id' = ${userId}
            or ${auditEntry.names}->>'target' = ${person.email})`,
        ),
      );
    const name = sql`to_jsonb(${ERASED}::text)`;
    await tx
      .update(jobEvent)
      .set({ data: sql`jsonb_set(${jobEvent.data}, '{by,name}', ${name})` })
      .where(
        and(
          eq(jobEvent.organizationId, organizationId),
          sql`${jobEvent.data}->'by'->>'id' = ${userId}`,
        ),
      );
    await tx
      .update(jobInput)
      .set({ data: sql`jsonb_set(${jobInput.data}, '{from}', ${name})` })
      .where(
        and(
          eq(jobInput.organizationId, organizationId),
          eq(jobInput.userId, userId),
          sql`${jobInput.data} ? 'from'`,
        ),
      );
    await w.audit(actor(by), "person.erase", { kind: "person", id: userId });
    await w.notify("settings", userId);
  });
