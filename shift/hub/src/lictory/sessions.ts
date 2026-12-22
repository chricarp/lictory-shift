import { jobMachine } from "@lictory/shift-contracts";
import { gitCredentialResponse } from "@lictory/shift-contracts/node-protocol";
import { and, eq, isNotNull } from "drizzle-orm";
import { lictorySession as session } from "../db/schema.ts";
import { ShiftError, type Hub, type Write } from "../domain/core.ts";
import { cancelLocked, lockJob } from "../domain/jobs.ts";
import { deleteSecret, readSecret, storeSecret } from "../domain/secrets.ts";
import { assignment, type Assignment, type Repository } from "./protocol.ts";

export type Session = typeof session.$inferSelect;
export const active = (org: string, id: string) =>
  and(eq(session.organizationId, org), eq(session.connectionId, id), isNotNull(session.leaseId));
export const same = (s: Session) =>
  and(
    active(s.organizationId, s.connectionId),
    eq(session.sessionId, s.sessionId),
    eq(session.attempt, s.attempt),
  );
const purpose = (s: Pick<Session, "connectionId" | "sessionId" | "attempt">) =>
  `lictory:${s.connectionId}:${s.sessionId}:${s.attempt}`;

export async function closeSession(w: Write, s: Session, reason?: string) {
  if (s.jobId && reason) {
    const row = await lockJob(w.tx, w.organizationId, s.jobId);
    if (jobMachine.allows(row.state, "cancel"))
      await cancelLocked(w, row, { kind: "system", id: s.connectionId, name: "Lictory" }, reason);
  }
  await w.tx
    .update(session)
    .set({ leaseId: null, gitId: null, gitExpiresAt: null, failure: reason ?? s.failure })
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

export async function remember(
  hub: Hub,
  w: Write,
  connectionId: string,
  a: Assignment,
  expiresAt: Date,
) {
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
  if (last && last.attempt >= a.attempt) return null;
  if (last?.leaseId) await closeSession(w, last, "Lictory reassigned the session.");
  const leaseId = await storeSecret(
    w.tx,
    hub.config,
    w.organizationId,
    purpose({ ...key, attempt: a.attempt }),
    JSON.stringify(a),
  );
  const values = {
    ...key,
    attempt: a.attempt,
    leaseId,
    expiresAt,
    inputCursor: a.inputCursor,
    acked: 0,
    eventBase: 0,
    jobId: null,
    failure: null,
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
  return saved;
}

export async function readAssignment(hub: Hub, s: Session) {
  return assignment.parse(
    JSON.parse(await readSecret(hub.db, hub.config, s.organizationId, purpose(s), s.leaseId!)),
  );
}

export async function storeGit(hub: Hub, w: Write, s: Session, repo: Repository) {
  const auth = repo.auth;
  const expires = auth?.expiresAt && new Date(auth.expiresAt);
  if (
    !auth ||
    !expires ||
    expires.getTime() < Date.now() + 30_000 ||
    expires.getTime() > Date.now() + 24 * 3600_000
  )
    throw new ShiftError(
      "invalid",
      "Set up short-lived git access in Lictory or connect the code host in Shift.",
    );
  const gitId = await storeSecret(
    w.tx,
    hub.config,
    w.organizationId,
    purpose(s) + ":git",
    JSON.stringify(auth),
  );
  await w.tx.update(session).set({ gitId, gitExpiresAt: expires }).where(same(s));
  if (s.gitId) await deleteSecret(w.tx, w.organizationId, s.gitId);
}

export async function sessionGit(hub: Hub, s: Session) {
  if (!s.gitId) return null;
  if (!s.gitExpiresAt || s.gitExpiresAt.getTime() <= Date.now())
    throw new ShiftError("unavailable", "Git access expired. Retry after the runner refreshes it.");
  return gitCredentialResponse.parse(
    JSON.parse(
      await readSecret(hub.db, hub.config, s.organizationId, purpose(s) + ":git", s.gitId),
    ),
  );
}
