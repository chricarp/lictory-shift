import fs from "node:fs/promises";
import {
  jobMachine,
  liveAttemptStates,
  nodeMachine,
  ONLINE_SECONDS,
  passes,
  type Cause,
} from "@lictory/shift-contracts";
import type { heartbeatRequest } from "@lictory/shift-contracts/node-protocol";
import { and, asc, eq, gt, inArray, isNull, lt, not, notInArray, or, sql } from "drizzle-orm";
import type { z } from "zod";
import { attempt, job, jobInput, node, project, workerPass } from "../db/schema.ts";
import { backoffMs, hostKey, reportFailure } from "./breaker.ts";
import { hash, logLine, sameHash, write, type Hub, type Write } from "./core.ts";
import {
  carry,
  endAttempt,
  lockJob,
  log,
  moveJob,
  isHeld,
  openRequests,
  saveJob,
  wakeParked,
  type JobRow,
} from "./jobs.ts";
import { executionAuthorized } from "./leases.ts";

// What becomes of a job whose attempt ended before its work was done.

type NodeRow = typeof node.$inferSelect;
type AttemptRow = typeof attempt.$inferSelect;
const live = inArray(attempt.state, [...liveAttemptStates]);

/** Attempts a job may lose in a row, for no known reason and without saving anything new, before a person looks. */
export const MAX_RECOVERIES = 3;

export type GivenBack = {
  state: "lost" | "released";
  text: string;
  /** Null: nobody knows. */
  cause: Cause | null;
  until?: string;
  connectionId?: string;
  /** The agent was. Only publishing is left. */
  done?: boolean;
  /** Somewhere else it can go on at once. */
  elsewhere?: boolean;
};

/**
 * Ends a live attempt whose work is not done and decides how the job goes on. A job that waits for a
 * person keeps waiting, without a node. What passes by itself is waited for and never counts against
 * the job. Only losses nobody can explain do, and they start over whenever the job saves something new.
 */
export async function giveBack(
  hub: Pick<Hub, "config">,
  w: Write,
  row: JobRow,
  held: AttemptRow,
  how: GivenBack,
): Promise<void> {
  if (held.stopping || !jobMachine.allows(row.state, "requeue")) {
    return stopped(w, row);
  }
  const waiting = row.state === "waiting";
  await endAttempt(w, row, how.state, how.text, { cause: how.cause, keepRequests: waiting });
  if (waiting) return park(w, row, held);

  // An attempt that never got to the agent leaves the next one with the same thing to do.
  const nextReason = how.done
    ? "publish"
    : held.state === "assigned" || held.reason === "publish"
      ? held.reason
      : "recovery";
  const { cause } = how;
  if (cause && passes(cause)) {
    if (cause === "host") {
      const [p] = await w.tx
        .select({ id: project.id, connectionId: project.connectionId })
        .from(project)
        .where(and(eq(project.id, row.projectId), eq(project.organizationId, w.organizationId)));
      how = {
        ...how,
        text: "Cannot reach the repository.",
        ...(p!.connectionId && { connectionId: p!.connectionId }),
      };
      await reportFailure(
        w.tx,
        hub.config,
        { organizationId: w.organizationId, kind: "host", key: hostKey(p!) },
        { cause: "host", text: how.text },
      );
    }
    const [before] = await w.tx
      .select({ n: sql<number>`count(*)::int`, since: sql<Date | null>`min(${attempt.endedAt})` })
      .from(attempt)
      .where(
        and(
          eq(attempt.organizationId, w.organizationId),
          eq(attempt.jobId, row.id),
          eq(attempt.cause, cause),
          gt(attempt.endedAt, sql`now() - interval '1 hour'`),
        ),
      );
    // Another node takes over at once, and the queue itself knows when a budget has room again.
    const pause = !how.elsewhere && !["node", "hub", "budget"].includes(cause);
    const until =
      how.until ??
      (pause
        ? new Date(Date.now() + backoffMs(hub.config, before!.n - 1)).toISOString()
        : undefined);
    await moveJob(w, row, "requeue", "queued", {
      nextReason,
      notBefore: pause ? new Date(until!) : null,
      wait: {
        on: cause,
        text: how.text,
        since: new Date(before!.since ?? Date.now()).toISOString(),
        ...(until && { until }),
        ...(how.connectionId && { connectionId: how.connectionId }),
      },
    });
    return;
  }

  const recoveries = row.recoveries + 1;
  // New work starts the count over, but not for a job that takes one machine after another down.
  const [lost] = await w.tx
    .select({
      times: sql<number>`count(*)::int`,
      machines: sql<number>`count(distinct ${attempt.nodeId})::int`,
    })
    .from(attempt)
    .where(
      and(
        eq(attempt.organizationId, w.organizationId),
        eq(attempt.jobId, row.id),
        eq(attempt.state, "lost"),
        isNull(attempt.cause),
        gt(attempt.endedAt, sql`now() - interval '1 hour'`),
      ),
    );
  const { times, machines } = lost!;
  if (recoveries > MAX_RECOVERIES || machines > MAX_RECOVERIES) {
    const often =
      recoveries > MAX_RECOVERIES
        ? `This was attempt ${recoveries} in a row to end that way`
        : `This job lost ${machines} machines within an hour`;
    await moveJob(w, row, "requeue", "failed", {
      recoveries,
      cause: cause ?? "node",
      error: `${how.text} ${often}, so Shift stopped. Retry when the cause is fixed.`,
    });
    const key = `gave-up:${row.id}:${row.generation}`;
    if (row.sourceKind === "review") await w.enqueue("job.finished", key, { jobId: row.id });
    return;
  }
  // A machine that went silent once says nothing about the next one.
  const before = Math.max(recoveries, times) - 1;
  const until =
    how.state === "lost" && !before ? null : new Date(Date.now() + backoffMs(hub.config, before));
  await moveJob(w, row, "requeue", "queued", {
    recoveries,
    nextReason,
    notBefore: until,
    wait: {
      on: cause ?? "node",
      text: how.text,
      ...(until && { until: until.toISOString() }),
    },
  });
}

/** The attempt of a job that was taken away is over, and its job stays as people left it. */
export async function stopped(w: Write, row: JobRow): Promise<void> {
  await endAttempt(w, row, "canceled", null, { keepRequests: row.parkedAt !== null });
  // Someone may have resumed it meanwhile.
  await w.notify("work", row.id, row.projectId);
}

/** Leaves a job that waits for a person without a node, or lets it go on when they spoke meanwhile. */
export async function park(w: Write, row: JobRow, held: AttemptRow): Promise<void> {
  const parked = await saveJob(w, row, { parkedAt: new Date() });
  if ((await openRequests(w, row).limit(1)).length) return;
  const [said] = await w.tx
    .select({ kind: jobInput.kind })
    .from(jobInput)
    .where(
      and(
        eq(jobInput.organizationId, w.organizationId),
        eq(jobInput.jobId, row.id),
        gt(jobInput.seq, held.inputAcked),
        inArray(jobInput.kind, ["message", "answer", "finish"]),
        not(isHeld),
      ),
    )
    .orderBy(sql`${jobInput.kind} = 'finish'`)
    .limit(1);
  if (said) await wakeParked(w, parked, said.kind === "finish" ? "publish" : "answer");
}

/** Whether the hub was away so recently that a silent node may only have been waiting for it. */
export async function hubWasAway(hub: Hub): Promise<boolean> {
  const { SHIFT_LEASE_SECONDS: lease } = hub.config;
  const [row] = await hub.db
    .select({
      away: sql<boolean>`coalesce(bool_or(
        (${workerPass.id} = 'hub' and ${workerPass.at} < now() - make_interval(secs => ${lease / 3}))
        or (${workerPass.id} = 'hub-back' and ${workerPass.at} > now() - make_interval(secs => ${lease}))), false)`,
    })
    .from(workerPass)
    .where(inArray(workerPass.id, ["hub", "hub-back"]));
  return row!.away;
}
/** Every process that answers nodes calls this every few seconds, so all know since when nodes can be heard. */
export async function keepPresence(hub: Pick<Hub, "db" | "config">): Promise<void> {
  // The subquery reads what was there before this statement.
  await hub.db.execute(sql`with seen as (
      insert into worker_pass (id, at) values ('hub', now())
      on conflict (id) do update set at = now()
      returning (select p.at from worker_pass p where p.id = 'hub') as before)
    insert into worker_pass (id, at) select 'hub-back', now() from seen
    where before is null or before < now() - make_interval(secs => ${hub.config.SHIFT_LEASE_SECONDS / 3})
    on conflict (id) do update set at = now()`);
}

/** Takes back every attempt whose node went silent. Returns how many. Safe to run on several hubs at once. */
export async function recoverLost(hub: Hub, limit = 50): Promise<number> {
  // Stopped nodes are no longer waited for, whatever happened to the hub.
  const stopped = notInArray(node.state, [...nodeMachine.steps.quarantine.from]);
  const away = await hubWasAway(hub);
  if (!away) await noticeSilent(hub);
  const rows = await hub.db
    .select({
      id: attempt.id,
      jobId: attempt.jobId,
      organizationId: attempt.organizationId,
      node: node.name,
      stopped: sql<boolean>`${stopped}`,
      online: sql<boolean>`${node.lastSeenAt} > now() - make_interval(secs => ${ONLINE_SECONDS})`,
    })
    .from(attempt)
    .innerJoin(
      node,
      and(eq(node.id, attempt.nodeId), eq(node.organizationId, attempt.organizationId)),
    )
    .where(and(live, lt(attempt.leaseExpiresAt, sql`now()`), away ? stopped : undefined))
    .limit(limit);
  let recovered = 0;
  for (const found of rows) {
    await write(hub, found.organizationId, async (w) => {
      const row = await lockJob(w.tx, found.organizationId, found.jobId);
      const [still] = await w.tx
        .select()
        .from(attempt)
        .where(
          and(
            eq(attempt.organizationId, w.organizationId),
            eq(attempt.id, found.id),
            live,
            lt(attempt.leaseExpiresAt, sql`now()`),
          ),
        )
        .for("update");
      if (!still) return;
      if (!found.online && !found.stopped)
        await log(w, row, [{ type: "lost", data: { machine: found.node, attemptId: found.id } }]);
      await giveBack(hub, w, row, still, {
        state: "lost",
        text: found.stopped
          ? `${found.node} was taken out of service.`
          : found.online
            ? `${found.node} no longer has this job.`
            : `${found.node} stopped responding.`,
        cause: found.stopped ? "node" : null,
      });
      recovered++;
      const { organizationId, jobId, node: machine } = found;
      logLine("warn", "Job lost its machine", { organizationId, jobId, machine });
    });
  }
  return recovered;
}
/** Says once of each machine in service that it went silent, and notes for how long it was. */
async function noticeSilent(hub: Hub): Promise<void> {
  const silent = sql`n.last_seen_at + make_interval(secs => ${ONLINE_SECONDS})`;
  await hub.db
    .execute(sql`update machine_outage o set "to" = least(now(), greatest(n.last_seen_at, o."from"))
    from machine n where n.id = o.machine_id and o."to" is null and (${silent} > now() or n.state = 'removed')`);
  // As above, `before` is what was there. Not while the hub was away: this then looks back over that time.
  const rows = await hub.db.execute<{
    organizationId: string;
    machine: string;
  }>(sql`with looked as (
      insert into worker_pass (id, at) values ('machines', now())
      on conflict (id) do update set at = now()
      returning (select p.at from worker_pass p where p.id = 'machines') as before),
    lost as (
      select n.id, n.organization_id, n.name, n.last_seen_at from machine n, looked
      where n.state = 'active' and ${silent} <= now() and ${silent} > before),
    noted as (
      insert into machine_outage (organization_id, machine_id, "from")
      select organization_id, id, last_seen_at from lost on conflict do nothing)
    select organization_id as "organizationId", name as machine from lost`);
  for (const row of rows) logLine("warn", "Machine lost", row);
}
async function noticeBack(hub: Hub, by: NodeRow): Promise<void> {
  const silent = by.lastSeenAt.getTime() + ONLINE_SECONDS * 1000;
  if (silent > Date.now()) return;
  const [looked] = await hub.db.select().from(workerPass).where(eq(workerPass.id, "machines"));
  if (looked && looked.at.getTime() >= silent)
    logLine("info", "Machine back", { organizationId: by.organizationId, machine: by.name });
}

/** The nightly backup counts as failed once it is this late, whatever became of it. */
const BACKUP_HOURS = 48;
/** What backup.sh noted. No age: it never made one here. Outside of Compose that is no problem: others save it. */
export async function lastBackup(hub: Pick<Hub, "db" | "config">) {
  // As `deploy/database.sh` tells them apart. Of a PostgreSQL that is not ours, backup.sh saves only the settings.
  const ours = hub.config.SHIFT_DATABASE_URL.endsWith("@postgres:5432/shift");
  const what = ours ? "backup" : "copy of the settings";
  const rows = await hub.db
    .select({
      id: workerPass.id,
      age: sql<number>`extract(epoch from now() - ${workerPass.at})::int`,
    })
    .from(workerPass)
    .where(inArray(workerPass.id, ["backup", "backup-failed", "backup-start"]));
  const age = rows.find((r) => r.id === "backup")?.age ?? null;
  const failed = rows.some((r) => r.id === "backup-failed");
  const elapsed = age ?? rows.find((r) => r.id === "backup-start")?.age ?? 0;
  const problem = failed
    ? `Nightly ${what} failed.`
    : elapsed > BACKUP_HOURS * 3600
      ? `No nightly ${what} in two days.`
      : null;
  return {
    age,
    failed,
    problem: problem && (ours ? problem : `${problem} The database is backed up by you.`),
  };
}

/** Set by deploy/compose.yaml, from the disk of the installation. */
const mounted = "/etc/lictory-shift/ca.pem";
export const underCompose = () => process.env.NODE_EXTRA_CA_CERTS === mounted;
// The backups are on that disk too. The container's own can be another.
export async function freeDiskBytes() {
  const paths = underCompose() ? [".", mounted] : ["."];
  const sizes = await Promise.all(
    paths.map(async (path) => {
      const { bavail, bsize } = await fs.statfs(path);
      return bavail * bsize;
    }),
  );
  return Math.min(...sizes);
}

export async function hubTrouble(hub: Hub) {
  const [{ problem }, bytes] = await Promise.all([
    lastBackup(hub),
    freeDiskBytes().catch(() => null),
  ]);
  const lines: { id: string; name: string; text: string }[] = [];
  if (bytes === null || bytes < 5000 * 2 ** 20)
    lines.push({
      id: "disk",
      name: "Hub disk",
      text:
        bytes === null
          ? "Cannot measure free space. Check the hub disk."
          : `${Math.floor(bytes / 2 ** 20)} MB free. Free at least 5 GB on the hub.`,
    });
  if (problem)
    lines.push({ id: "backup", name: "Backup", text: problem + " Run sh backup.sh on the hub." });
  return lines;
}

type Listed = z.output<typeof heartbeatRequest>["attempts"];
/**
 * What a heartbeat tells beyond the leases it renews. Returns the attempts the node has again:
 * declared lost while it was away, but nobody else has begun.
 */
export async function reconcile(
  hub: Hub,
  by: NodeRow,
  listed: Listed,
  held: ReadonlySet<string>,
): Promise<string[]> {
  await noticeBack(hub, by);
  if (!nodeMachine.allows(by.state, "quarantine")) return [];
  const mine = and(eq(attempt.organizationId, by.organizationId), eq(attempt.nodeId, by.id));
  const ids = listed.map((a) => a.attemptId);
  const rows = await hub.db
    .select({ id: attempt.id, jobId: attempt.jobId, state: attempt.state })
    .from(attempt)
    .where(
      and(
        mine,
        or(
          // It never heard that it got this job.
          and(
            live,
            ids.length ? notInArray(attempt.id, ids) : undefined,
            lt(
              attempt.createdAt,
              sql`now() - make_interval(secs => ${hub.config.SHIFT_LEASE_SECONDS / 3})`,
            ),
            sql`${attempt.leaseExpiresAt} <= ${attempt.createdAt} + make_interval(secs => ${hub.config.SHIFT_LEASE_SECONDS + 1})`,
          ),
          ids.length ? and(eq(attempt.state, "lost"), inArray(attempt.id, ids)) : undefined,
        ),
      ),
    )
    .orderBy(asc(attempt.jobId));
  const again: string[] = [];
  for (const found of rows) {
    if (held.has(found.id)) continue;
    await write(hub, by.organizationId, async (w) => {
      // The project before the job, like a claim: an emergency stop sees this attempt or prevents it.
      const [allowed] = await w.tx
        .select({ id: job.id })
        .from(job)
        .innerJoin(
          project,
          and(eq(project.organizationId, job.organizationId), eq(project.id, job.projectId)),
        )
        .where(
          and(
            eq(job.organizationId, by.organizationId),
            eq(job.id, found.jobId),
            executionAuthorized,
            eq(project.stopped, false),
            isNull(project.archivedAt),
          ),
        )
        .for("share", { of: project });
      const row = await lockJob(w.tx, by.organizationId, found.jobId);
      const [now] = await w.tx
        .select()
        .from(attempt)
        .where(and(mine, eq(attempt.id, found.id), eq(attempt.state, found.state)))
        .for("update");
      if (!now) return;
      const claim = listed.find((a) => a.attemptId === now.id);
      if (!claim)
        return giveBack(hub, w, row, now, {
          state: "lost",
          text: `${by.name} never got this job.`,
          cause: "node",
        });
      if (
        !allowed ||
        !sameHash(now.leaseHash, hash(claim.leaseToken)) ||
        now.generation !== row.generation ||
        !jobMachine.allows(row.state, "readopt") ||
        // It is queued because someone started it anew, not because this node was lost.
        (row.state === "queued" && !row.wait) ||
        (now.clockStoppedAt === null && now.deadline <= new Date())
      )
        return;
      const state = row.parkedAt ? "waiting" : now.startedAt ? "running" : "assigned";
      await w.tx
        .update(attempt)
        .set({
          state,
          endedAt: null,
          error: null,
          cause: null,
          leaseExpiresAt: sql`clock_timestamp() + make_interval(secs => ${hub.config.SHIFT_LEASE_SECONDS})`,
        })
        .where(eq(attempt.id, now.id));
      await carry(w, row, { generation: now.generation, acked: now.inputAcked }, false);
      await moveJob(w, row, "readopt", state, {
        recoveries: Math.max(0, row.recoveries - 1),
        notBefore: null,
        ...(state === "waiting" && { wait: row.wait }),
      });
      again.push(now.id);
    });
  }
  return again;
}
