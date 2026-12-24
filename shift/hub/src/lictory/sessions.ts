import { jobMachine, liveAttemptStates } from "@lictory/shift-contracts";
import { gitCredentialResponse } from "@lictory/shift-contracts/node-protocol";
import { and, eq, gt, inArray, isNotNull, sql } from "drizzle-orm";
import type { Executor } from "../db/client.ts";
import { attempt, connection, job, lictorySession as session, project } from "../db/schema.ts";
import { newId, ShiftError, type Actor, type Hub, type Write } from "../domain/core.ts";
import { cancelLocked, endAttempt, lockJob } from "../domain/jobs.ts";
import { deleteSecret, readSecret, storeSecret } from "../domain/secrets.ts";
import { assignment, type Assignment, type Repository } from "./protocol.ts";

export type Session = typeof session.$inferSelect;
export const active = (org: string, id: string) =>
  and(eq(session.organizationId, org), eq(session.connectionId, id), isNotNull(session.leaseId));
export const same = (s: Session) =>
  and(active(s.organizationId, s.connectionId), eq(session.grant, s.grant));
const purpose = (s: Pick<Session, "connectionId" | "grant">) =>
  `lictory:${s.connectionId}:${s.grant}`;

/** What Lictory does, or a person there. Lictory vouches for them, so their name says where it is from. */
export const lictoryActor = (id: string, person?: string): Actor => ({
  id,
  kind: "system",
  name: person ? `${person} in Lictory` : "Lictory",
});

/** Ends the claim. A job that still runs stops at once: without Lictory's lease it may write nothing. */
export async function closeSession(w: Write, s: Session, reason?: string) {
  if (s.jobId && reason) {
    const row = await lockJob(w.tx, w.organizationId, s.jobId);
    if (jobMachine.allows(row.state, "cancel"))
      await cancelLocked(w, row, lictoryActor(s.connectionId), reason);
    await endAttempt(w, row, "canceled");
  }
  await w.tx
    .update(session)
    .set({ leaseId: null, gitId: null, gitExpiresAt: null, returned: null })
    .where(same(s));
  if (s.leaseId) await deleteSecret(w.tx, w.organizationId, s.leaseId);
  if (s.gitId) await deleteSecret(w.tx, w.organizationId, s.gitId);
}

export async function closeSessions(w: Write, id: string, reason: string) {
  const rows = await w.tx
    .select()
    .from(session)
    .where(active(w.organizationId, id))
    .orderBy(session.jobId);
  for (const s of rows) await closeSession(w, s, reason);
}

/** Keeps a claim. A session claimed again, after a retry or its way through the queue, replaces its last claim. */
export async function remember(
  hub: Hub,
  w: Write,
  connectionId: string,
  a: Assignment,
  expiresAt: Date,
): Promise<Session> {
  const key = { organizationId: w.organizationId, connectionId, sessionId: a.sessionId };
  const [last] = await w.tx
    .select()
    .from(session)
    .where(
      and(
        eq(session.organizationId, w.organizationId),
        eq(session.connectionId, connectionId),
        eq(session.sessionId, a.sessionId),
      ),
    );
  if (last?.leaseId) await closeSession(w, last, "Lictory gave the session out again.");
  const grant = newId("grant");
  const leaseId = await storeSecret(
    w.tx,
    hub.config,
    w.organizationId,
    purpose({ connectionId, grant }),
    JSON.stringify(a),
  );
  const values = {
    ...key,
    grant,
    leaseId,
    expiresAt,
    inputCursor: a.inputCursor,
    acked: 0,
    eventBase: 0,
    jobId: null,
    returned: null,
    stuckSince: null,
    usedBefore: { inputTokens: 0, outputTokens: 0, costMicroUsd: 0 },
  };
  const [saved] = await w.tx
    .insert(session)
    .values(values)
    .onConflictDoUpdate({
      target: [session.connectionId, session.sessionId],
      set: values,
      setWhere: eq(session.organizationId, w.organizationId),
    })
    .returning();
  return saved!;
}

export async function readAssignment(hub: Hub, s: Session, tx: Executor = hub.db) {
  return assignment.parse(
    JSON.parse(await readSecret(tx, hub.config, s.organizationId, purpose(s), s.leaseId!)),
  );
}

/** How Lictory's sessions work, for the agent. It is not part of the task people read. */
export async function guidanceFor(hub: Hub, w: Write, jobId: string) {
  const [s] = await w.tx
    .select()
    .from(session)
    .where(
      and(
        eq(session.organizationId, w.organizationId),
        eq(session.jobId, jobId),
        isNotNull(session.leaseId),
      ),
    );
  return s ? (await readAssignment(hub, s, w.tx)).guidance : null;
}

/** Lictory is asked again for a credential that names no end, or a far one, after this long. */
const REFRESH_MS = 3600_000;
export async function storeGit(hub: Hub, w: Write, s: Session, { auth, url }: Repository) {
  if (!auth) return;
  if (!url.startsWith("https://") && !hub.config.SHIFT_LOCAL_REPOSITORIES)
    throw new ShiftError("invalid", "Lictory gave a password for an address without HTTPS.");
  const expires = auth.expiresAt ? new Date(auth.expiresAt).getTime() : Infinity;
  if (expires < Date.now() + 30_000)
    throw new ShiftError("unavailable", "The Git access Lictory gave has already expired.");
  const gitId = await storeSecret(
    w.tx,
    hub.config,
    w.organizationId,
    purpose(s) + ":git",
    JSON.stringify(auth),
  );
  await w.tx
    .update(session)
    .set({ gitId, gitExpiresAt: new Date(Math.min(expires, Date.now() + REFRESH_MS)) })
    .where(same(s));
  if (s.gitId) await deleteSecret(w.tx, w.organizationId, s.gitId);
}

export async function sessionGit(hub: Hub, s: Session) {
  if (!s.gitId) return null;
  if (!s.gitExpiresAt || s.gitExpiresAt.getTime() <= Date.now())
    throw new ShiftError("unavailable", "Git access expired. It goes on when Lictory renews it.");
  return gitCredentialResponse.parse(
    JSON.parse(
      await readSecret(hub.db, hub.config, s.organizationId, purpose(s) + ":git", s.gitId),
    ),
  );
}

/** What a live attempt works on for Lictory, while both leases hold. Null: nothing it may reach. */
export async function boundTo(hub: Hub, org: string, attemptId: string) {
  const [found] = await hub.db
    .select({ project, session, job, connection })
    .from(session)
    .innerJoin(
      job,
      and(eq(job.organizationId, org), eq(job.id, session.jobId), eq(job.authority, "lictory")),
    )
    .innerJoin(
      project,
      and(
        eq(project.id, job.projectId),
        eq(project.organizationId, org),
        eq(project.lictoryConnectionId, session.connectionId),
      ),
    )
    .innerJoin(
      connection,
      and(eq(connection.id, session.connectionId), eq(connection.organizationId, org)),
    )
    .innerJoin(
      attempt,
      and(
        eq(attempt.organizationId, org),
        eq(attempt.jobId, job.id),
        eq(attempt.generation, job.generation),
      ),
    )
    .where(
      and(
        eq(session.organizationId, org),
        isNotNull(session.leaseId),
        gt(session.expiresAt, sql`clock_timestamp()`),
        eq(attempt.id, attemptId),
        inArray(attempt.state, [...liveAttemptStates]),
        gt(attempt.leaseExpiresAt, sql`clock_timestamp()`),
      ),
    );
  return found ?? null;
}
