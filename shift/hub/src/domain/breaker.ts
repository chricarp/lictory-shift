import type { Cause, Wait } from "@lictory/shift-contracts";
import { and, eq, gt, sql } from "drizzle-orm";
import type { Config } from "../config.ts";
import type { Executor } from "../db/client.ts";
import { attempt, breaker, job, agent, modelConnection, project } from "../db/schema.ts";
import { logLine, writer, write, type Hub, type Write } from "./core.ts";

// A model connection or code host that keeps failing is left alone. Jobs that need it wait in the
// queue instead of failing one by one, one of them tries it again from time to time, and the first
// success lets all of them go on. The state is in the database, so every hub knows the same.

type Row = typeof breaker.$inferSelect;
export type Service = { organizationId: string; kind: Row["kind"]; key: string };
export type Failure = {
  cause: Cause;
  text: string;
  /** When the service itself says it will answer again. */
  until?: Date;
  /** Trying again soon is pointless: a refused credential, a spent account. */
  sure?: boolean;
};

/** Failures in a row before it counts as down. A code host's calls already tried several times. */
const LIMIT = { model: 3, host: 1 };
/** From 15 seconds, doubled each time, to 5 minutes. */
export const backoffMs = (config: Pick<Config, "SHIFT_LEASE_SECONDS">, tries: number) =>
  Math.min(
    ((config.SHIFT_LEASE_SECONDS * 1000) / 6) * 2 ** Math.min(tries, 10),
    config.SHIFT_LEASE_SECONDS * 3334,
  );

const where = (s: Service) =>
  and(
    eq(breaker.organizationId, s.organizationId),
    eq(breaker.kind, s.kind),
    eq(breaker.key, s.key),
  );

/** The code host a project's work goes to. */
export const hostKey = (p: { id: string; connectionId: string | null }) => p.connectionId ?? p.id;

export async function reportFailure(
  tx: Executor,
  config: Pick<Config, "SHIFT_LEASE_SECONDS">,
  service: Service,
  failure: Failure,
): Promise<void> {
  const [added] = await tx
    .insert(breaker)
    .values({
      ...service,
      cause: failure.cause,
      text: failure.text,
      since: sql`now()`,
      failures: 0,
    })
    .onConflictDoNothing()
    .returning();
  const [row] = added
    ? [added]
    : await tx.select().from(breaker).where(where(service)).for("update");
  // Calls begun before it was known to be down say nothing new.
  if (!row || (row.until && row.until > new Date())) return;
  const failures = row.failures + 1;
  const asked = (failure.until?.getTime() ?? 0) - Date.now();
  const down =
    row.until !== null ||
    failures >= LIMIT[service.kind] ||
    failure.sure ||
    asked > (config.SHIFT_LEASE_SECONDS * 1000) / 3;
  const pause = Math.max(asked, backoffMs(config, Math.max(0, failures - LIMIT[service.kind])));
  await tx
    .update(breaker)
    .set({
      failures,
      cause: failure.cause,
      text: failure.text,
      until: down ? new Date(Date.now() + pause) : null,
      probeJobId: null,
      probeUntil: null,
    })
    .where(where(service));
  const { organizationId, kind, key } = service;
  if (down) {
    if (!row.until)
      logLine("warn", "Connection down", { organizationId, kind, key, cause: failure.cause });
    // Also each time it tries again: people see when.
    await tx.execute(
      sql`select pg_notify('shift', ${JSON.stringify({ organizationId, topic: "settings", id: key })})`,
    );
  }
}

async function freeJobs(w: Write, kind: Service["kind"], key: string) {
  // Also the jobs that ran into it and remember when to come back.
  const freed = await w.tx
    .update(job)
    .set({ notBefore: null, wait: null })
    .where(
      and(
        eq(job.organizationId, w.organizationId),
        eq(job.state, "queued"),
        gt(job.notBefore, sql`now()`),
        kind === "host"
          ? sql`(${job.wait}->>'connectionId' = ${key} or (${job.projectId} = ${key} and ${job.wait}->>'on' = 'host'))`
          : sql`${job.wait}->>'connectionId' = ${key}`,
      ),
    )
    .returning({ id: job.id });
  if (freed.length) await w.notify("work", key);
}

// Let one queued job try now. Only reading the repository proves it is back.
export async function retryHost(w: Write, key: string) {
  const [changed] = await w.tx
    .update(breaker)
    .set({ until: sql`now()` })
    .where(
      and(
        where({ organizationId: w.organizationId, kind: "host", key }),
        gt(breaker.until, sql`now()`),
      ),
    )
    .returning({ key: breaker.key });
  if (!changed) return;
  await freeJobs(w, "host", key);
  await w.notify("work", key);
}

/** It works. Whoever waited for it goes on. */
export async function closeBreaker(w: Write, kind: Service["kind"], key: string): Promise<void> {
  await freeJobs(w, kind, key);
  const [closed] = await w.tx
    .delete(breaker)
    .where(where({ organizationId: w.organizationId, kind, key }))
    .returning({ until: breaker.until });
  if (!closed?.until) return;
  logLine("info", "Connection back", { organizationId: w.organizationId, kind, key });
  await w.notify("settings", key);
  await w.notify("work", key);
}
export const reportSuccess = (hub: Pick<Hub, "db">, s: Service): Promise<void> =>
  write(hub, s.organizationId, (w) => closeBreaker(w, s.kind, s.key));

/** What a job that needs this service waits for, or null when it may be used. */
export const breakerWait = (row: Row): Wait | null =>
  (row.until && {
    on: row.cause,
    text: row.text,
    since: row.since.toISOString(),
    until: row.until.toISOString(),
    ...(!row.key.startsWith("prj") && { connectionId: row.key }),
  }) ||
  null;

/** Everything that is down in an organization, by what a job needs. */
export async function openBreakers(tx: Executor, organizationId: string) {
  const rows = await tx.select().from(breaker).where(eq(breaker.organizationId, organizationId));
  const down = new Map(rows.map((r) => [`${r.kind} ${r.key}`, breakerWait(r)]));
  return (
    connectionId: string | null,
    p: { id: string; connectionId: string | null } | null,
  ): Wait | null =>
    (connectionId && down.get(`model ${connectionId}`)) ||
    (p && down.get(`host ${hostKey(p)}`)) ||
    null;
}

/** For a query over jobs with their project and agent: what they need is up, or it is their turn to try it. */
export const servicesUp = sql`not exists (select 1 from ${breaker}
  where ${breaker.organizationId} = ${job.organizationId} and ${breaker.until} is not null
  and ((${breaker.kind} = 'model' and ${job.nextReason} <> 'publish' and ${breaker.key} = ${agent.connectionId})
    or (${breaker.kind} = 'host' and ${breaker.key} = coalesce(${project.connectionId}, ${project.id})))
  and (${breaker.until} > now() or (${breaker.probeUntil} > now() and ${breaker.probeJobId} <> ${job.id})))`;

/** Lets this job use its services: at once when they are up, or as the one that tries. False: another job does. */
export async function takeProbe(
  tx: Executor,
  config: Pick<Config, "SHIFT_LEASE_SECONDS">,
  services: Service[],
  jobId: string,
): Promise<boolean> {
  const mine: Row[] = [];
  for (const service of services) {
    const [row] = await tx.select().from(breaker).where(where(service)).for("update");
    if (!row?.until) continue;
    const taken = row.probeUntil && row.probeUntil > new Date() && row.probeJobId !== jobId;
    if (row.until > new Date() || taken) return false;
    mine.push(row);
  }
  for (const row of mine)
    await tx
      .update(breaker)
      .set({ probeJobId: jobId, probeUntil: new Date(Date.now() + backoffMs(config, 10)) })
      .where(where(row));
  return true;
}
/** The attempt that tried is over. The next job may. */
export const endProbe = (tx: Executor, organizationId: string, jobId: string) =>
  tx
    .update(breaker)
    .set({ probeJobId: null, probeUntil: null })
    .where(and(eq(breaker.organizationId, organizationId), eq(breaker.probeJobId, jobId)));

type Call = {
  organizationId: string;
  projectId?: string;
  attemptId: string;
  connection: { id: string; name: string };
};
/** Only its own model can stop an agent. A helper's leaves it at work. */
const ownModel = (connectionId: string) =>
  sql`exists (select 1 from ${job} join ${agent} on ${agent.id} = ${job.agentId}
    where ${job.id} = ${attempt.jobId} and ${agent.connectionId} = ${connectionId})`;
/** A model call failed for a reason that is not the job's. If the agent gives up now, this is why. */
export async function callFailed(
  hub: Pick<Hub, "db" | "config">,
  { organizationId, attemptId, connection, projectId }: Call,
  failure: Failure,
): Promise<void> {
  const trouble: Wait = {
    on: failure.cause,
    text: failure.text,
    since: new Date().toISOString(),
    ...(failure.until && { until: failure.until.toISOString() }),
    ...(failure.cause !== "budget" && { connectionId: connection.id }),
  };
  await hub.db.transaction(async (tx) => {
    const [changed] = await tx
      .update(attempt)
      .set({ trouble })
      .where(
        and(
          eq(attempt.id, attemptId),
          eq(attempt.organizationId, organizationId),
          ownModel(connection.id),
          sql`${attempt.trouble} - 'since' is distinct from ${JSON.stringify(trouble)}::jsonb - 'since'`,
        ),
      )
      .returning({ jobId: attempt.jobId });
    if (changed && projectId)
      await writer(tx, organizationId).notify("job", changed.jobId, projectId);
    // A spent budget is ours, not the provider's.
    if (failure.cause !== "budget")
      await reportFailure(
        tx,
        hub.config,
        { organizationId, kind: "model", key: connection.id },
        failure,
      );
  });
}
/** A complete answer: whatever failed before is over, for this attempt and for the connection. */
export async function callWorked(hub: Pick<Hub, "db">, call: Call): Promise<void> {
  const service: Service = {
    organizationId: call.organizationId,
    kind: "model",
    key: call.connection.id,
  };
  const theConnection = and(
    eq(modelConnection.id, service.key),
    eq(modelConnection.organizationId, service.organizationId),
  );
  const [row] = await hub.db
    .select({
      jobId: attempt.jobId,
      troubled: sql<boolean>`${attempt.trouble} is not null and ${ownModel(service.key)}`,
      breaker: breaker.key,
      problem: modelConnection.problem,
    })
    .from(attempt)
    .leftJoin(breaker, where(service))
    .leftJoin(modelConnection, theConnection)
    .where(and(eq(attempt.id, call.attemptId), eq(attempt.organizationId, call.organizationId)));
  if (row?.troubled)
    await write(hub, call.organizationId, async (w) => {
      await w.tx
        .update(attempt)
        .set({ trouble: null })
        .where(and(eq(attempt.id, call.attemptId), eq(attempt.organizationId, w.organizationId)));
      if (call.projectId) await w.notify("job", row.jobId, call.projectId);
    });
  // What the last check found is over as well.
  if (row?.problem)
    await write(hub, call.organizationId, async (w) => {
      await w.tx.update(modelConnection).set({ problem: null }).where(theConnection);
      await w.notify("settings", service.key);
    });
  if (row?.breaker) await reportSuccess(hub, service);
}
