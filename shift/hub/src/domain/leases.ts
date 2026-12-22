import {
  boundEvent,
  jobMachine,
  liveAttemptStates,
  nodeEventData,
  nodeMachine,
  requestMachine,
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
  gatewayKey,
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
import { bundleIn, offerUpdate } from "./releases.ts";
import { addUsage } from "./usage.ts";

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
const leaseEnd = (hub: Hub) =>
  sql`clock_timestamp() + make_interval(secs => ${hub.config.SHIFT_LEASE_SECONDS})`;
// Fail closed even while all bridge workers are down.
export const executionAuthorized = sql`(${job.authority} = 'shift' or exists (
  select 1 from lictory_session ls where ls.organization_id = ${job.organizationId}
    and ls.job_id = ${job.id} and ls.lease_id is not null and ls.expires_at > clock_timestamp()
))`;
/** At its deadline a node stops the agent and saves the work. Its lease lasts that much longer. */
const GRACE = sql`interval '2 minutes'`;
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
      .where(and(eq(node.id, by.id), eq(node.organizationId, w.organizationId)))
      .returning();
    const held = new Set<string>();
    if (input.attempts.length) {
      const pairs = input.attempts.map((a) =>
        and(eq(attempt.id, a.attemptId), eq(attempt.leaseHash, hash(a.leaseToken))),
      );
      // Take locks in emergencyStop's order. A WHERE clause evaluated before a lock wait
      // cannot tell us whether the lease still holds when the wait ends.
      const owned = and(
        eq(attempt.organizationId, w.organizationId),
        eq(attempt.nodeId, by.id),
        live,
        or(...pairs),
      );
      await w.tx
        .select({ id: attempt.id })
        .from(attempt)
        .where(owned)
        .orderBy(attempt.jobId)
        .for("update");
      const rows = await w.tx
        .update(attempt)
        .set({ leaseExpiresAt: leaseEnd(hub) })
        .where(
          and(
            owned,
            gt(attempt.leaseExpiresAt, sql`clock_timestamp()`),
            gt(attempt.deadline, sql`clock_timestamp() - ${GRACE}`),
            inArray(
              attempt.jobId,
              w.tx
                .select({ id: job.id })
                .from(job)
                .where(and(eq(job.organizationId, by.organizationId), executionAuthorized)),
            ),
          ),
        )
        .returning({ id: attempt.id });
      for (const { id } of rows) held.add(id);
    }
    const update = await offerUpdate(w, bundleIn(hub.config.SHIFT_NODE_BUNDLE), row!);
    // Clients hear about a node when what they show of it changed, not at every beat.
    if (
      Date.now() - by.lastSeenAt.getTime() > 40_000 ||
      by.machine.freeMemoryMb !== input.machine.freeMemoryMb
    )
      await w.notify("node", by.id);
    return {
      acceptsWork: nodeMachine.allows(row!.state, "drain"),
      leaseSeconds: hub.config.SHIFT_LEASE_SECONDS,
      attempts: input.attempts.map((a) => ({
        attemptId: a.attemptId,
        held: held.has(a.attemptId),
      })),
      ...(update && { update }),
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
      .where(and(eq(node.id, by.id), eq(node.organizationId, by.organizationId)));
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
          executionAuthorized,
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
      );

    let projectLocked = false;
    for (const candidate of candidates) {
      const [target] = await tx
        .select()
        .from(project)
        .where(
          and(
            eq(project.id, candidate.projectId),
            eq(project.organizationId, by.organizationId),
            isNull(project.pausedAt),
            isNull(project.archivedAt),
          ),
        )
        .for("update", projectLocked ? { skipLocked: true } : {});
      if (!target) continue;
      projectLocked = true;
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
        .where(and(eq(job.id, candidate.id), eq(job.state, "queued"), executionAuthorized))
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
      const overBudget = await budgetProblem(tx, by.organizationId, row.projectId, chosen!);
      if (overBudget) {
        if (row.reason !== overBudget) await saveJob(w, row, { reason: overBudget });
        continue;
      }
      // Like setNode, take the node after the job. Recheck placement and capacity under the lock.
      const [current] = await tx
        .select({ node, pool })
        .from(node)
        .innerJoin(pool, eq(pool.id, node.poolId))
        .where(and(eq(node.id, by.id), eq(node.organizationId, by.organizationId)))
        .for("update", { of: node });
      if (
        !current ||
        !nodeMachine.allows(current.node.state, "drain") ||
        (chosen!.profile.poolId
          ? chosen!.profile.poolId !== current.pool.id
          : !current.pool.isDefault) ||
        (current.pool.projectIds && !current.pool.projectIds.includes(row.projectId)) ||
        (chosen!.profile.harness !== "acp" &&
          !current.node.machine.harnesses.some((h) => h.id === chosen!.profile.harness))
      )
        return null;
      const [used] = await tx
        .select({ n: count() })
        .from(attempt)
        .where(and(eq(attempt.nodeId, by.id), eq(attempt.organizationId, by.organizationId), live));
      if (used!.n >= current.node.machine.slots) return null;
      return assign(hub, w, current.node, target, row, chosen!);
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
  // firstPrompt bounds message history at 30,000 characters. Deliver the rest whole by polling.
  let room = 30_000;
  const overflow = messages.findIndex(({ from, text }, i) => {
    room -= from.length + 2 + text.length + (i ? 2 : 0);
    return room < 0;
  });
  const inputCursor = overflow < 0 ? row.lastInputSeq : messages[overflow]!.seq - 1;
  if (overflow >= 0) messages.length = overflow;
  const saved = await moveJob(w, row, "assign", "assigned", { generation });
  await w.tx.insert(attempt).values({
    id: attemptId,
    organizationId: row.organizationId,
    jobId: row.id,
    generation,
    nodeId: by.id,
    reason: row.nextReason,
    leaseHash: hash(leaseToken),
    leaseExpiresAt: leaseEnd(hub),
    deadline,
    inputCursor: row.lastInputSeq,
    inputAcked: inputCursor,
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
      ...(row.sourceKind === "review" && { readOnly: true }),
      prompt:
        row.sourceKind === "review"
          ? row.task
          : firstPrompt({ project: target, job: saved, messages }),
      interactive: row.interactive,
      url: `${hub.config.SHIFT_URL}/jobs/${row.id}`,
    },
    repository: {
      key: target.id,
      cloneUrl:
        row.authority === "lictory"
          ? `${hub.config.SHIFT_URL}/api/v1/lictory/git/${row.organizationId}/${attemptId}`
          : target.connectionId
            ? `${hub.config.SHIFT_URL}/api/v1/git/${row.organizationId}/${target.id}`
            : target.cloneUrl,
      baseBranch: row.baseBranch,
      branch: row.branch,
      resumeRef: row.checkpointRef,
      setupCommand: row.sourceKind === "review" ? null : target.setupCommand,
    },
    profile: { harness, model, options, runtimeMode, command, ...access },
    allowedHosts: target.policy.allowedHosts ?? null,
    inputCursor,
    deadline: deadline.toISOString(),
    maxSeconds: minutes * 60,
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
      .where(
        and(
          eq(attempt.organizationId, by.organizationId),
          eq(attempt.id, lease.attemptId),
          eq(attempt.nodeId, by.id),
        ),
      );
    if (!found || !sameHash(found.leaseHash, hash(lease.leaseToken))) throw lost();
    const row = await lockJob(w.tx, by.organizationId, found.jobId);
    const [held] = await w.tx
      .select()
      .from(attempt)
      .where(and(eq(attempt.id, found.id), eq(attempt.organizationId, w.organizationId)))
      .for("update");
    if (!(liveAttemptStates as readonly string[]).includes(held!.state)) {
      // A node that repeats a request whose answer it never got is told the same again.
      const same = ended?.(held!);
      if (same !== undefined) return same;
      throw lost();
    }
    // Check the database clock after both locks. Recovery may not have swept an expired lease yet.
    const [valid] = await w.tx
      .select({ id: job.id })
      .from(job)
      .where(
        and(
          eq(job.organizationId, by.organizationId),
          eq(job.id, row.id),
          executionAuthorized,
          sql`${held!.leaseExpiresAt.toISOString()}::timestamptz > clock_timestamp()`,
        ),
      );
    if (!valid) throw lost();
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
  const bounded = boundEvent(event.data);
  if (
    event.type === "request" &&
    JSON.stringify(event.data.action) !== JSON.stringify(bounded.action)
  )
    throw acknowledged("This request is too large to approve safely. Send a smaller action.");
  const parsed = nodeEventData[event.type].safeParse(bounded);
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
    // The engine no longer wants an answer. Never infer approval from a node event.
    if (event.type === "request_withdrawn") {
      const [expired] = await w.tx
        .update(jobRequest)
        .set({ state: "expired" })
        .where(
          and(
            eq(jobRequest.organizationId, w.organizationId),
            eq(jobRequest.jobId, row.id),
            eq(jobRequest.generation, held.generation),
            eq(jobRequest.externalId, String(event.data.requestId)),
            inArray(jobRequest.state, [...requestMachine.steps.expire.from]),
          ),
        )
        .returning({ id: jobRequest.id });
      if (expired) await w.notify("request", expired.id, row.projectId);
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
      if (!added && row.authority === "lictory")
        throw acknowledged("A request ID cannot be reused in one attempt. Send a new ID.");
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

/** What the harness says it used, as a running total. Counted only when the gateway does not meter the calls. */
async function recordHarnessUsage(
  w: Write,
  row: JobRow,
  held: AttemptRow,
  total: { inputTokens: number; cachedInputTokens: number; outputTokens: number },
): Promise<void> {
  const [metered] = await w.tx
    .select({ hash: gatewayKey.hash })
    .from(gatewayKey)
    .where(
      and(eq(gatewayKey.attemptId, held.id), eq(gatewayKey.organizationId, row.organizationId)),
    )
    .limit(1);
  if (metered) return;
  // The job lock serializes reports. Keep one subtotal per UTC day, and never let a delayed
  // report reduce what was already counted.
  const prior = await w.tx
    .select({
      usage: usageRecord,
      today: sql<boolean>`(${usageRecord.at} at time zone 'utc')::date = (now() at time zone 'utc')::date`,
    })
    .from(usageRecord)
    .where(
      and(
        eq(usageRecord.organizationId, row.organizationId),
        eq(usageRecord.jobId, row.id),
        eq(usageRecord.attemptId, held.id),
        eq(usageRecord.source, "harness"),
      ),
    );
  const before = prior.find((r) => r.today)?.usage;
  const id = before?.id ?? newId("harness");
  const subtotal = (key: keyof typeof total) =>
    Math.max(
      before?.[key] ?? 0,
      total[key] - prior.reduce((n, r) => n + (r.today ? 0 : r.usage[key]), 0),
    );
  const values = {
    inputTokens: subtotal("inputTokens"),
    cachedInputTokens: subtotal("cachedInputTokens"),
    outputTokens: subtotal("outputTokens"),
    model: null,
    costMicroUsd: null,
  };
  if (
    prior.length &&
    values.inputTokens === (before?.inputTokens ?? 0) &&
    values.outputTokens === (before?.outputTokens ?? 0) &&
    values.cachedInputTokens === (before?.cachedInputTokens ?? 0)
  )
    return;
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
  await addUsage(
    w.tx,
    { organizationId: row.organizationId, projectId: row.projectId, jobId: row.id },
    {
      inputTokens: values.inputTokens - (before?.inputTokens ?? 0),
      cachedInputTokens: values.cachedInputTokens - (before?.cachedInputTokens ?? 0),
      outputTokens: values.outputTokens - (before?.outputTokens ?? 0),
      costMicroUsd: null,
    },
  );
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
      .where(
        and(
          eq(jobInput.organizationId, row.organizationId),
          eq(jobInput.jobId, row.id),
          gt(jobInput.seq, after),
          sql`${jobInput.data}->>'workspaceAttempt' is distinct from ${attemptId}`,
          // Only messages can carry over. Never replay a previous attempt's answers or controls.
          or(
            gt(jobInput.seq, held.inputCursor),
            and(eq(jobInput.kind, "message"), gt(jobInput.seq, held.inputAcked)),
          ),
        ),
      )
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
      if (input.pushed && (row.sourceKind === "review" || input.pushed.branch !== row.branch))
        throw new ProtocolError("invalid", "The pushed branch is not this job's branch.");
      if (input.usage) await recordHarnessUsage(w, row, held, input.usage);
      // A message that arrived while the agent was finishing is not lost: the agent goes back for it.
      const unread =
        input.outcome === "completed" ? await messagesAfter(w.tx, row.id, held.inputAcked) : [];
      await endAttempt(w, row, input.outcome, input.error);
      if (input.pushed) await recordPushed(w, row, input.pushed);
      const done = await moveJob(w, row, "finish", input.outcome, {
        summary: row.sourceKind === "review" ? input.summary : (input.summary ?? row.summary),
        error: input.error,
        recoveries: 0,
      });
      if (unread.some((m) => m.workspaceAttempt !== held.id) && row.authority === "shift")
        await moveJob(w, done, "followUp", "queued", {
          nextReason: "follow_up",
          handoff: null,
        });
      else if (row.authority === "lictory")
        await w.enqueue("lictory.finished", `finished:${attemptId}`, { jobId: row.id, attemptId });
      else if (input.outcome === "completed" || row.sourceKind === "review")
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
    else if (row.sourceKind === "review")
      await w.enqueue("job.finished", `gave-up:${row.id}:${row.generation}`, { jobId: row.id });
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
      if (input.planned)
        await moveJob(w, row, "requeue", "queued", {
          nextReason: "recovery",
          reason: input.reason,
        });
      else await requeue(w, row, input.reason);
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
