import {
  boundEvent,
  jobMachine,
  LEASE_SECONDS,
  liveAttemptStates,
  nodeEventData,
  nodeMachine,
  type Assignment,
  type NodeEvent,
  type ProtocolErrorKind,
} from "@lictory/shift-contracts";
import type {
  eventsRequest,
  finishRequest,
  heartbeatRequest,
  heartbeatResponse,
  JobInput,
  releaseRequest,
  startRequest,
} from "@lictory/shift-contracts/node-protocol";
import { and, asc, count, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { z } from "zod";
import type { Transaction } from "../db/client.ts";
import {
  attempt,
  job,
  jobInput,
  jobRequest,
  modelConnection,
  node,
  pool,
  profile,
  project,
  projectMember,
  usageRecord,
} from "../db/schema.ts";
import { loadPerson, projectCapabilitiesOf } from "./access.ts";
import { budgetProblem } from "./budgets.ts";
import { recordPushed } from "./changes.ts";
import {
  hash,
  newId,
  newSecret,
  sameHash,
  write,
  type Actor,
  type Hub,
  type Write,
} from "./core.ts";
import {
  endAttempt,
  jobName,
  lockJob,
  log,
  messagesAfter,
  moveJob,
  saveJob,
  type JobRow,
} from "./jobs.ts";
import { credentialProblem, grantModelAccess } from "./model-access.ts";
import { firstPrompt } from "./prompt.ts";

export type NodeRow = typeof node.$inferSelect;
type AttemptRow = typeof attempt.$inferSelect;

export class ProtocolError extends Error {
  readonly kind: ProtocolErrorKind;
  readonly detail: Record<string, unknown>;
  constructor(kind: ProtocolErrorKind, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.kind = kind;
    this.detail = detail;
  }
}
const lost = () =>
  new ProtocolError("lease_lost", "This attempt is no longer yours. Stop it and publish nothing.");
const leaseEnd = sql`now() + ${sql.raw(`interval '${LEASE_SECONDS} seconds'`)}`;
const live = inArray(attempt.state, [...liveAttemptStates]);
const system: Actor = { kind: "system", id: "shift", name: "Shift" };

/** How many machines a job may lose before a person has to look. */
export const MAX_RECOVERIES = 3;

export async function heartbeat(
  hub: Hub,
  by: NodeRow,
  input: z.output<typeof heartbeatRequest>,
): Promise<z.input<typeof heartbeatResponse>> {
  return write(hub, by.organizationId, async (w) => {
    const [row] = await w.tx
      .update(node)
      .set({ machine: input.machine, lastError: input.lastError, lastSeenAt: sql`now()` })
      .where(eq(node.id, by.id))
      .returning();
    const held = new Set<string>();
    if (input.attempts.length) {
      const pairs = input.attempts.map((a) =>
        and(eq(attempt.id, a.attemptId), eq(attempt.leaseHash, hash(a.leaseToken))),
      );
      const rows = await w.tx
        .update(attempt)
        .set({ leaseExpiresAt: leaseEnd })
        .where(and(eq(attempt.nodeId, by.id), live, or(...pairs)))
        .returning({ id: attempt.id });
      for (const { id } of rows) held.add(id);
    }
    // Clients hear about a node when what they show of it changed, not at every beat.
    if (
      Date.now() - by.lastSeenAt.getTime() > 40_000 ||
      by.machine.freeMemoryMb !== input.machine.freeMemoryMb
    )
      await w.notify("node", by.id);
    return {
      acceptsWork: nodeMachine.allows(row!.state, "drain"),
      attempts: input.attempts.map((a) => ({
        attemptId: a.attemptId,
        held: held.has(a.attemptId),
      })),
    };
  });
}

/** Whether the person who started a job may still have it run. */
async function requesterProblem(
  tx: Transaction,
  row: JobRow,
  visibility: "organization" | "private",
): Promise<string | null> {
  if (row.authority === "lictory" || !row.requestedBy) return null;
  const person = await loadPerson(tx, row.organizationId, row.requestedBy);
  const [added] = await tx
    .select()
    .from(projectMember)
    .where(
      and(eq(projectMember.projectId, row.projectId), eq(projectMember.userId, row.requestedBy)),
    );
  const allowed =
    person &&
    projectCapabilitiesOf(person, row.projectId, {
      visibility,
      memberRole: added?.role ?? null,
    }).includes("startJob");
  return allowed
    ? null
    : "Whoever started this job can no longer start work here. Someone else can resume it.";
}

/** Hands the node the next job it can run, or null. */
export function claim(hub: Hub, by: NodeRow): Promise<Assignment | null> {
  return write(hub, by.organizationId, async (w) => {
    const { tx } = w;
    const [self] = await tx
      .select({ node, pool })
      .from(node)
      .innerJoin(pool, eq(pool.id, node.poolId))
      .where(eq(node.id, by.id))
      .for("update", { of: node });
    if (!self || !nodeMachine.allows(self.node.state, "drain")) return null;
    const [busy] = await tx
      .select({ n: count() })
      .from(attempt)
      .where(and(eq(attempt.nodeId, by.id), live));
    if (busy!.n >= self.node.machine.slots) return null;

    const running = sql<number>`(select count(*)::int from job r where r.project_id = ${job.projectId} and r.state in ('assigned','running','waiting'))`;
    const candidates = await tx
      .select({ id: job.id, projectId: job.projectId })
      .from(job)
      .innerJoin(project, eq(project.id, job.projectId))
      .innerJoin(profile, eq(profile.id, job.profileId))
      .where(
        and(
          eq(job.organizationId, by.organizationId),
          eq(job.state, "queued"),
          or(isNull(job.notBefore), lt(job.notBefore, sql`now()`)),
          isNull(project.pausedAt),
          isNull(project.archivedAt),
          inArray(profile.harness, self.node.machine.harnesses.map((h) => h.id).concat("acp")),
          self.pool.isDefault
            ? or(isNull(profile.poolId), eq(profile.poolId, self.pool.id))
            : eq(profile.poolId, self.pool.id),
          self.pool.projectIds
            ? inArray(project.id, self.pool.projectIds.length ? self.pool.projectIds : [""])
            : undefined,
          sql`${running} < (${project.policy}->>'maxConcurrentJobs')::int`,
        ),
      )
      // Among equals the project with the least running goes first, so one busy team never starves the rest.
      .orderBy(
        sql`case ${job.priority} when 'urgent' then 0 when 'normal' then 1 else 2 end`,
        running,
        asc(job.createdAt),
      )
      .limit(20);

    for (const candidate of candidates) {
      const [target] = await tx
        .select()
        .from(project)
        .where(eq(project.id, candidate.projectId))
        .for("update");
      const [now] = await tx
        .select({ n: count() })
        .from(job)
        .where(
          and(
            eq(job.projectId, candidate.projectId),
            inArray(job.state, ["assigned", "running", "waiting"]),
          ),
        );
      if (now!.n >= target!.policy.maxConcurrentJobs) continue;
      const [row] = await tx
        .select()
        .from(job)
        .where(and(eq(job.id, candidate.id), eq(job.state, "queued")))
        .for("update", { skipLocked: true });
      if (!row) continue;
      const [chosen] = await tx
        .select({ profile, connection: modelConnection })
        .from(profile)
        .leftJoin(modelConnection, eq(modelConnection.id, profile.connectionId))
        .where(eq(profile.id, row.profileId));
      const problem =
        (await requesterProblem(tx, row, target!.visibility)) ??
        credentialProblem(chosen!.profile, chosen!.connection, row);
      if (problem) {
        await moveJob(w, row, "hold", "held", { reason: problem }, system);
        continue;
      }
      const overBudget = await budgetProblem(tx, by.organizationId, row.projectId);
      if (overBudget) {
        if (row.reason !== overBudget) await saveJob(w, row, { reason: overBudget });
        continue;
      }
      return assign(hub, w, self.node, target!, row, chosen!);
    }
    return null;
  });
}

async function assign(
  hub: Hub,
  w: Write,
  by: NodeRow,
  target: typeof project.$inferSelect,
  row: JobRow,
  chosen: {
    profile: typeof profile.$inferSelect;
    connection: typeof modelConnection.$inferSelect | null;
  },
): Promise<Assignment> {
  const leaseToken = newSecret("lease");
  const attemptId = newId("att");
  const generation = row.generation + 1;
  const minutes = row.interactive
    ? Math.max(chosen.profile.maxMinutes, 1440)
    : chosen.profile.maxMinutes;
  const deadline = new Date(Date.now() + minutes * 60_000);
  const messages =
    generation > 1 || row.lastInputSeq > 0 ? await messagesAfter(w.tx, row.id, 0) : [];
  const saved = await moveJob(w, row, "assign", "assigned", { generation });
  await w.tx
    .insert(attempt)
    .values({
      id: attemptId,
      organizationId: row.organizationId,
      jobId: row.id,
      generation,
      nodeId: by.id,
      reason: row.nextReason,
      leaseHash: hash(leaseToken),
      leaseExpiresAt: leaseEnd,
      deadline,
      inputCursor: row.lastInputSeq,
      inputAcked: row.lastInputSeq,
    });
  await log(w, saved, [
    { type: "assigned", data: { nodeId: by.id, node: by.name, attemptId, reason: row.nextReason } },
  ]);
  const access = await grantModelAccess(hub, w, {
    attemptId,
    jobId: row.id,
    reason: row.nextReason,
    ...chosen,
  });
  const { harness, model, options, runtimeMode, command } = chosen.profile;
  return {
    attemptId,
    leaseToken,
    generation,
    job: {
      id: row.id,
      name: jobName(target.key, row.number),
      title: row.title,
      prompt: firstPrompt({ project: target, job: saved, messages }),
      interactive: row.interactive,
      url: `${hub.config.SHIFT_URL}/jobs/${row.id}`,
    },
    repository: {
      cloneUrl: target.cloneUrl,
      baseBranch: row.baseBranch,
      branch: row.branch,
      resumeRef: row.checkpointRef,
      setupCommand: target.setupCommand,
    },
    profile: { harness, model, options, runtimeMode, command, ...access },
    inputCursor: row.lastInputSeq,
    deadline: deadline.toISOString(),
  };
}

type Lease = { attemptId: string; leaseToken: string };
/** Runs a node's write with its job and attempt locked, and only while its lease holds. */
export function withLease<T>(
  hub: Hub,
  by: NodeRow,
  lease: Lease,
  run: (w: Write, row: JobRow, held: AttemptRow) => Promise<T>,
  ended?: (held: AttemptRow) => T | undefined,
): Promise<T> {
  return write(hub, by.organizationId, async (w) => {
    const [found] = await w.tx
      .select()
      .from(attempt)
      .where(and(eq(attempt.id, lease.attemptId), eq(attempt.nodeId, by.id)));
    if (!found || !sameHash(found.leaseHash, hash(lease.leaseToken))) throw lost();
    const row = await lockJob(w.tx, by.organizationId, found.jobId);
    const [held] = await w.tx.select().from(attempt).where(eq(attempt.id, found.id)).for("update");
    if (!(liveAttemptStates as readonly string[]).includes(held!.state)) {
      // A node that repeats a request whose answer it never got is told the same again.
      const same = ended?.(held!);
      if (same !== undefined) return same;
      throw lost();
    }
    return run(w, row, held!);
  });
}

export const started = (
  hub: Hub,
  by: NodeRow,
  attemptId: string,
  input: z.output<typeof startRequest>,
) =>
  withLease(hub, by, { attemptId, leaseToken: input.leaseToken }, async (w, row, held) => {
    if (!jobMachine.allows(row.state, "start")) return;
    await w.tx
      .update(attempt)
      .set({ state: "running", startedAt: sql`now()` })
      .where(eq(attempt.id, held.id));
    await moveJob(w, row, "start", "running", {
      startedAt: row.startedAt ?? new Date(),
      baseSha: row.baseSha ?? input.baseSha,
    });
  });

const acknowledged = (reason: string) => new ProtocolError("invalid", reason);
function readEvent(event: NodeEvent): NodeEvent {
  const parsed = nodeEventData[event.type].safeParse(boundEvent(event.data));
  if (!parsed.success)
    throw acknowledged(
      `Event ${event.seq} (${event.type}) is not valid: ${parsed.error.issues[0]?.message}`,
    );
  return { ...event, data: parsed.data };
}

export const appendEvents = (
  hub: Hub,
  by: NodeRow,
  attemptId: string,
  input: z.output<typeof eventsRequest>,
) =>
  withLease(hub, by, { attemptId, leaseToken: input.leaseToken }, async (w, row, held) => {
    const fresh = input.events.filter((e) => e.seq > held.acceptedSeq).map(readEvent);
    fresh.forEach((e, i) => {
      if (e.seq !== held.acceptedSeq + i + 1)
        throw new ProtocolError("sequence_gap", "Events are missing before this batch.", {
          acked: held.acceptedSeq,
        });
    });
    const acked = fresh.at(-1)?.seq ?? held.acceptedSeq;
    if (fresh.length) {
      await log(
        w,
        row,
        fresh.map((e) => ({ type: e.type, data: e.data, at: new Date(e.at) })),
      );
      await w.tx.update(attempt).set({ acceptedSeq: acked }).where(eq(attempt.id, held.id));
    }
    if (input.usage) await recordHarnessUsage(w, row, held, input.usage);
    await followEvents(w, row, held, fresh);
    await w.notify("job", row.id, row.projectId);
    return { acked };
  });

/** Lets the log change the job: open requests, checkpoints, idle and working. */
async function followEvents(
  w: Write,
  row: JobRow,
  held: AttemptRow,
  events: NodeEvent[],
): Promise<void> {
  const set: Partial<JobRow> = {};
  let idle: boolean | null = null;
  for (const event of events) {
    if (event.type === "checkpoint") {
      const data = event.data as { ref: string; sha: string };
      // A node names only refs of its own job and generation, so it cannot point a later one elsewhere.
      if (data.ref.startsWith(checkpointPrefix(row.id, held.generation)))
        Object.assign(set, { checkpointRef: data.ref, checkpointSha: data.sha });
    }
    if (event.type === "status") {
      const { phase } = event.data as { phase: string };
      idle = phase === "idle" ? true : phase === "working" ? false : idle;
    }
    if (event.type === "request") {
      const data = event.data as {
        requestId: string;
        kind: "permission" | "question";
        title: string;
        detail?: string;
        action?: unknown;
        options: { id: string; label: string }[];
      };
      const id = newId("req");
      const [added] = await w.tx
        .insert(jobRequest)
        .values({
          id,
          organizationId: row.organizationId,
          jobId: row.id,
          generation: held.generation,
          externalId: data.requestId,
          kind: data.kind,
          title: data.title,
          detail: data.detail ?? null,
          action: data.action ?? null,
          options: data.options,
        })
        .onConflictDoNothing()
        .returning({ id: jobRequest.id });
      if (added) await w.notify("request", id, row.projectId);
    }
  }
  const [open] = await w.tx
    .select({ n: count() })
    .from(jobRequest)
    .where(and(eq(jobRequest.jobId, row.id), eq(jobRequest.state, "open")));
  const waits =
    open!.n > 0 ? "Needs an answer." : idle && row.interactive ? "Waiting for a message." : null;
  if (waits && jobMachine.allows(row.state, "wait")) {
    await w.tx.update(attempt).set({ state: "waiting" }).where(eq(attempt.id, held.id));
    await moveJob(w, row, "wait", "waiting", { ...set, reason: waits });
  } else if (!waits && idle === false && jobMachine.allows(row.state, "proceed")) {
    await w.tx.update(attempt).set({ state: "running" }).where(eq(attempt.id, held.id));
    await moveJob(w, row, "proceed", "running", set);
  } else if (Object.keys(set).length) await saveJob(w, row, set);
}
export const checkpointPrefix = (jobId: string, generation: number) =>
  `refs/lictory-shift/${jobId}/${generation}/`;

/** What the harness says it used, as a running total. Counted only when the gateway did not meter the calls. */
async function recordHarnessUsage(
  w: Write,
  row: JobRow,
  held: AttemptRow,
  total: { inputTokens: number; cachedInputTokens: number; outputTokens: number },
): Promise<void> {
  const [metered] = await w.tx
    .select({ id: usageRecord.id })
    .from(usageRecord)
    .where(and(eq(usageRecord.attemptId, held.id), eq(usageRecord.source, "gateway")))
    .limit(1);
  if (metered) return;
  const id = `harness:${held.id}`;
  const [before] = await w.tx
    .select()
    .from(usageRecord)
    .where(eq(usageRecord.id, id))
    .for("update");
  const values = { ...total, model: null, costMicroUsd: null };
  await w.tx
    .insert(usageRecord)
    .values({
      id,
      organizationId: row.organizationId,
      projectId: row.projectId,
      jobId: row.id,
      attemptId: held.id,
      source: "harness",
      ...values,
    })
    .onConflictDoUpdate({ target: usageRecord.id, set: values });
  await w.tx
    .update(job)
    .set({
      inputTokens: sql`${job.inputTokens} + ${total.inputTokens - (before?.inputTokens ?? 0)}`,
      cachedInputTokens: sql`${job.cachedInputTokens} + ${total.cachedInputTokens - (before?.cachedInputTokens ?? 0)}`,
      outputTokens: sql`${job.outputTokens} + ${total.outputTokens - (before?.outputTokens ?? 0)}`,
      costMicroUsd: null,
    })
    .where(eq(job.id, row.id));
}

/** Steering after `after`. Asking for it confirms that everything up to `after` reached the engine. */
export const readInputs = (
  hub: Hub,
  by: NodeRow,
  attemptId: string,
  leaseToken: string,
  after: number,
): Promise<{ jobId: string; inputs: JobInput[] }> =>
  withLease(hub, by, { attemptId, leaseToken }, async (w, row, held) => {
    if (after > row.lastInputSeq) throw new ProtocolError("invalid", "There is no such input yet.");
    if (after > held.inputAcked)
      await w.tx.update(attempt).set({ inputAcked: after }).where(eq(attempt.id, held.id));
    const rows = await w.tx
      .select()
      .from(jobInput)
      .where(and(eq(jobInput.jobId, row.id), gt(jobInput.seq, Math.max(after, held.inputCursor))))
      .orderBy(asc(jobInput.seq))
      .limit(100);
    return {
      jobId: row.id,
      inputs: rows.map((r) => ({ ...r.data, seq: r.seq, kind: r.kind }) as JobInput),
    };
  });

export const finished = (
  hub: Hub,
  by: NodeRow,
  attemptId: string,
  input: z.output<typeof finishRequest>,
) =>
  withLease<void>(
    hub,
    by,
    { attemptId, leaseToken: input.leaseToken },
    async (w, row, held) => {
      if (input.lastSeq !== held.acceptedSeq)
        throw new ProtocolError("sequence_gap", "Send every event before finishing.", {
          acked: held.acceptedSeq,
        });
      if (input.pushed && input.pushed.branch !== row.branch)
        throw new ProtocolError("invalid", "The pushed branch is not this job's branch.");
      if (input.usage) await recordHarnessUsage(w, row, held, input.usage);
      // A message that arrived while the agent was finishing is not lost: the agent goes back for it.
      const unread =
        input.outcome === "completed" ? await messagesAfter(w.tx, row.id, held.inputAcked) : [];
      await endAttempt(w, row, input.outcome, input.error);
      if (input.pushed) await recordPushed(w, row, input.pushed);
      const done = await moveJob(w, row, "finish", input.outcome, {
        summary: input.summary ?? row.summary,
        error: input.error,
        recoveries: 0,
      });
      if (unread.length && row.authority === "shift")
        await moveJob(w, done, "followUp", "queued", {
          nextReason: "follow_up",
          handoff: unread.map((m) => `${m.from}: ${m.text}`).join("\n\n"),
        });
      else if (row.authority === "lictory")
        await w.enqueue("lictory.finished", `finished:${attemptId}`, { jobId: row.id, attemptId });
      else if (input.outcome === "completed")
        await w.enqueue("job.finished", `finished:${attemptId}`, { jobId: row.id });
    },
    (held) => (held.state === input.outcome ? (null as unknown as void) : undefined),
  );

/** Puts a job whose node is gone, or gave it back, in the queue again. After a few losses a person looks first. */
async function requeue(w: Write, row: JobRow, why: string): Promise<void> {
  const recoveries = row.recoveries + 1;
  if (recoveries > MAX_RECOVERIES) {
    await moveJob(w, row, "requeue", "failed", {
      recoveries,
      error: `${why} This was attempt ${recoveries} in a row to end that way, so Shift stopped. Retry when the cause is fixed.`,
    });
    if (row.authority === "lictory")
      await w.enqueue("lictory.finished", `gave-up:${row.id}:${row.generation}`, { jobId: row.id });
    return;
  }
  await moveJob(w, row, "requeue", "queued", {
    recoveries,
    nextReason: "recovery",
    reason: why,
    notBefore: new Date(Date.now() + 5000 * 3 ** (recoveries - 1)),
  });
}

export const released = (
  hub: Hub,
  by: NodeRow,
  attemptId: string,
  input: z.output<typeof releaseRequest>,
) =>
  withLease<void>(
    hub,
    by,
    { attemptId, leaseToken: input.leaseToken },
    async (w, row) => {
      await endAttempt(w, row, "released", input.reason);
      await requeue(w, row, input.reason);
    },
    (held) => (held.state === "released" ? (null as unknown as void) : undefined),
  );

/** Takes back every attempt whose node went silent. Returns how many. Safe to run on several hubs at once. */
export async function recoverLost(hub: Hub, limit = 50): Promise<number> {
  const rows = await hub.db
    .select({
      id: attempt.id,
      jobId: attempt.jobId,
      organizationId: attempt.organizationId,
      node: node.name,
    })
    .from(attempt)
    .innerJoin(node, eq(node.id, attempt.nodeId))
    .where(and(live, lt(attempt.leaseExpiresAt, sql`now()`)))
    .limit(limit);
  let recovered = 0;
  for (const found of rows) {
    await write(hub, found.organizationId, async (w) => {
      const row = await lockJob(w.tx, found.organizationId, found.jobId);
      const [still] = await w.tx
        .select({ id: attempt.id })
        .from(attempt)
        .where(and(eq(attempt.id, found.id), live, lt(attempt.leaseExpiresAt, sql`now()`)))
        .for("update");
      if (!still) return;
      const why = `${found.node} stopped responding.`;
      await endAttempt(w, row, "lost", why);
      await log(w, row, [{ type: "lost", data: { node: found.node, attemptId: found.id } }]);
      await requeue(w, row, why);
      recovered++;
    });
  }
  return recovered;
}
