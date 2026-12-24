import {
  applyFloor,
  boundEvent,
  eventAgent,
  wholeRequest,
  jobMachine,
  liveAttemptStates,
  nodeEventData,
  nodeMachine,
  ONLINE_SECONDS,
  passes,
  requestMachine,
  type Assignment,
  type Cause,
  type NodeEvent,
  type ProtocolErrorKind,
  type Wait,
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
import { isDeepStrictEqual } from "node:util";
import { and, asc, count, eq, gt, inArray, isNull, lt, not, or, sql } from "drizzle-orm";
import type { z } from "zod";
import { user } from "../db/auth-schema.ts";
import type { Executor } from "../db/client.ts";
import {
  attempt,
  gatewayKey,
  job,
  jobInput,
  jobEvent,
  jobRequest,
  modelConnection,
  node,
  pool,
  agent,
  project,
  usageRecord,
} from "../db/schema.ts";
import { actor, loadPerson, requireProject } from "./access.ts";
import { assignedVersions, blameVersion, orderFor, settle, settleNow } from "./agent-versions.ts";
import { closeBreaker, hostKey, servicesUp, takeProbe } from "./breaker.ts";
import { availability, eligibility, executing, queued } from "./eligibility.ts";
import { budgetCheck } from "./budgets.ts";
import { recordPushed, repairsSpent } from "./changes.ts";
import {
  hash,
  newId,
  newSecret,
  sameHash,
  takesPush,
  write,
  type Actor,
  type Hub,
  type Write,
  own,
} from "./core.ts";
import {
  answerLocked,
  clockRuns,
  endAttempt,
  jobName,
  lockJob,
  log,
  deliverHeld,
  isHeld,
  messagesAfter,
  moveJob,
  requesterProblem,
  saveJob,
  wakeParked,
  type JobRow,
} from "./jobs.ts";
import { withoutChange } from "./repairs.ts";
import { withLictory } from "../lictory/mcp.ts";
import { guidanceFor } from "../lictory/sessions.ts";
import { assignEnvironment, secretIdsFor } from "./environment.ts";
import { grantHelpers } from "./helpers.ts";
import { credentialProblem, grantModelAccess } from "./model-access.ts";
import { organizationRules } from "./settings.ts";
import { sessionKnows } from "./sessions.ts";
import { signInRefused, signInWorked } from "./sign-in.ts";
import { reportSignIns, signInsOf, type SignIns } from "./machine-sign-ins.ts";
import { continuation, firstPrompt, sinceCheckpoint, type Answered } from "./prompt.ts";
import { giveBack, park, reconcile, stopped } from "./recovery.ts";
import { bundleIn, offerUpdate } from "./releases.ts";
import { addUsage } from "./usage.ts";
import { dropWork, lastBranch, recordPublication, savedWork, trailers } from "./work.ts";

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
/** Its clock stands still while it waits for a person, or publishes. */
export const inTime = (grace = sql`interval '0'`) =>
  sql`(${attempt.clockStoppedAt} is not null or ${attempt.deadline} > clock_timestamp() - ${grace})`;
const live = inArray(attempt.state, [...liveAttemptStates]);
const system: Actor = { kind: "system", id: "shift", name: "Shift" };

export async function heartbeat(
  hub: Hub,
  by: NodeRow,
  input: z.output<typeof heartbeatRequest>,
): Promise<z.input<typeof heartbeatResponse>> {
  const held = new Set<string>();
  let yields = new Set<string>();
  const answer = await write(hub, by.organizationId, async (w) => {
    const mine = own(node, w.organizationId, by.id);
    const [before] = await w.tx.select().from(node).where(mine).for("update");
    const settled = await settle(w, { ...before!, machine: input.machine });
    const [row] = await w.tx
      .update(node)
      .set({
        ...settled,
        refusing: input.refusing ?? false,
        lastError: input.lastError,
        lastSeenAt: sql`now()`,
      })
      .where(mine)
      .returning();
    // An attempt is this node's until someone declared it lost, however long the hub or the node was away.
    // A quarantined node's leases were ended on purpose.
    if (input.attempts.length && nodeMachine.allows(row!.state, "quarantine")) {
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
            inTime(GRACE),
            inArray(
              attempt.jobId,
              w.tx
                .select({ id: job.id })
                .from(job)
                .where(and(eq(job.organizationId, by.organizationId), executionAuthorized)),
            ),
          ),
        )
        .returning({ id: attempt.id, state: attempt.state });
      for (const { id } of rows) held.add(id);
      const waiting = rows.filter((r) => r.state === "waiting").map((r) => r.id);
      if (waiting.length) yields = await yielding(hub, w, waiting);
    }
    const signedOut = input.signIns ? await reportSignIns(w, row!, input.signIns) : [];
    const update = await offerUpdate(w, bundleIn(hub.config.SHIFT_NODE_BUNDLE), row!);
    // Clients hear about a node when what they show of it changed, not at every beat.
    if (
      Date.now() - by.lastSeenAt.getTime() > 40_000 ||
      by.refusing !== (input.refusing ?? false) ||
      by.lastError?.message !== input.lastError?.message ||
      by.machine.slots !== input.machine.slots ||
      by.machine.version !== input.machine.version ||
      by.machine.updating !== input.machine.updating ||
      !isDeepStrictEqual(
        [by.agents, by.machine.harnesses, by.machine.agents],
        [row!.agents, row!.machine.harnesses, row!.machine.agents],
      )
    )
      await w.notify("node", by.id);
    return {
      acceptsWork: nodeMachine.allows(row!.state, "drain"),
      leaseSeconds: hub.config.SHIFT_LEASE_SECONDS,
      ...(update && { update }),
      agents: await orderFor(w, row!),
      ...(signedOut.length && { signedOut }),
    };
  });
  for (const id of await reconcile(hub, by, input.attempts, held)) held.add(id);
  return {
    ...answer,
    attempts: input.attempts.map((a) => ({
      attemptId: a.attemptId,
      held: held.has(a.attemptId),
      ...(yields.has(a.attemptId) && { park: true }),
    })),
  };
}

/** Its last attempt is over. One that was stopped may still be saving its work. */
const settled = sql`not exists (select 1 from attempt a where a.organization_id = ${job.organizationId}
  and a.job_id = ${job.id} and a.state in ('assigned','running','waiting'))`;
/** Among equals, work that has begun goes on before new work begins. */
const begun = sql`${job.generation} = 0`;

/**
 * Which of a machine's attempts give their slot away: one for each queued job that then can start, and
 * across all machines those that wait longest. A person gets a moment to answer an agent that is still there.
 */
async function yielding(hub: Hub, w: Write, mine: string[]) {
  const org = w.organizationId;
  const waits = await w.tx
    .select({
      id: attempt.id,
      nodeId: node.id,
      projectId: job.projectId,
      plans: attempt.plans,
    })
    .from(attempt)
    .innerJoin(job, own(job, org, attempt.jobId))
    .innerJoin(node, own(node, org, attempt.nodeId))
    .where(
      and(
        eq(attempt.organizationId, org),
        eq(attempt.state, "waiting"),
        eq(job.state, "waiting"),
        sql`${job.stateSince} < now() - make_interval(secs => ${hub.config.SHIFT_LEASE_SECONDS / 3})`,
        sql`${node.lastSeenAt} > now() - make_interval(secs => ${ONLINE_SECONDS})`,
      ),
    )
    .orderBy(job.stateSince, attempt.id);
  const yields = new Set<string>();
  if (!waits.some((a) => mine.includes(a.id))) return yields;
  const jobs = await queued(w.tx, org, and(executionAuthorized, settled, servicesUp));
  if (!jobs.length) return yields;
  const check = await availability(w.tx, org, [...new Set(jobs.map((j) => j.project.id))]);
  for (const j of jobs) {
    const on = check(j.project, j, j).wait?.on;
    if (on !== "slot" && on !== "project_limit") continue;
    for (let i = 0, n = j.jobs; n && i < waits.length;) {
      const after = check(j.project, j, j, waits[i]);
      if (after.problem || after.wait) i++;
      else {
        yields.add(waits.splice(i, 1)[0]!.id);
        n--;
      }
    }
  }
  return yields;
}

/** Hands the node the next job it can run, or null. */
export function claim(hub: Hub, by: NodeRow, shared = false): Promise<Assignment | null> {
  return write(hub, by.organizationId, async (w) => {
    const { tx } = w;
    const [self] = await tx
      .select({ node, pool })
      .from(node)
      .innerJoin(pool, own(pool, node.organizationId, node.poolId))
      .where(and(eq(node.id, by.id), eq(node.organizationId, by.organizationId)));
    if (!self || self.node.refusing || !nodeMachine.allows(self.node.state, "drain")) return null;
    const [busy] = await tx
      .select({ n: count() })
      .from(attempt)
      .where(and(eq(attempt.organizationId, by.organizationId), eq(attempt.nodeId, by.id), live));
    if (busy!.n >= self.node.machine.slots) return null;

    const counts = tx
      .select({ projectId: job.projectId, n: sql<number>`count(*)::int`.as("running") })
      .from(job)
      .where(and(eq(job.organizationId, by.organizationId), executing))
      .groupBy(job.projectId)
      .as("counts");
    const running = sql<number>`coalesce(${counts.n},0)`;
    const priority = sql<number>`case when ${job.runNext} then 0 when ${job.nextReason} = 'answer' then 1 else 2 end`;
    // A blocked agent must not hide another agent's work in the same project.
    const first = tx
      .selectDistinctOn([job.projectId, job.agentId], {
        projectId: job.projectId,
        agentId: job.agentId,
        priority: priority.as("rank"),
        running: running.as("busy"),
        createdAt: job.createdAt,
      })
      .from(job)
      .leftJoin(counts, eq(counts.projectId, job.projectId))
      .innerJoin(project, own(project, job.organizationId, job.projectId))
      .innerJoin(agent, own(agent, job.organizationId, job.agentId))
      .where(
        and(
          eq(job.organizationId, by.organizationId),
          eq(job.state, "queued"),
          shared ? undefined : sql`${job.sourceKind} <> 'pull'`,
          executionAuthorized,
          or(isNull(job.notBefore), lt(job.notBefore, sql`now()`)),
          settled,
          servicesUp,
          isNull(project.pausedAt),
          isNull(project.archivedAt),
          inArray(
            agent.codingTool,
            self.node.machine.harnesses.map((h) => h.id),
          ),
          self.pool.projectIds
            ? inArray(project.id, self.pool.projectIds.length ? self.pool.projectIds : [""])
            : undefined,
          sql`${running} < (${project.policy}->>'maxConcurrentJobs')::int`,
        ),
      )
      .orderBy(job.projectId, job.agentId, priority, begun, job.createdAt)
      .as("first");
    const candidates = await tx
      .select()
      .from(first)
      .orderBy(first.priority, first.running, first.createdAt);
    if (!candidates.length) return null;
    const budget = await budgetCheck(tx, by.organizationId, [
      ...new Set(candidates.map((c) => c.projectId)),
    ]);
    const { floor } = await organizationRules(tx, by.organizationId);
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
        .for("no key update", projectLocked ? { skipLocked: true } : {});
      if (!target) continue;
      projectLocked = true;
      const [now] = await tx
        .select({ n: count() })
        .from(job)
        .where(
          and(
            eq(job.projectId, candidate.projectId),
            eq(job.organizationId, by.organizationId),
            executing,
          ),
        );
      if (now!.n >= target!.policy.maxConcurrentJobs) continue;
      // Only the ID: PostgreSQL sorts whatever is selected, for every job in the queue.
      const [next] = await tx
        .select({ id: job.id })
        .from(job)
        .where(
          and(
            eq(job.projectId, candidate.projectId),
            eq(job.organizationId, by.organizationId),
            eq(job.agentId, candidate.agentId),
            eq(job.state, "queued"),
            shared ? undefined : sql`${job.sourceKind} <> 'pull'`,
            settled,
            or(isNull(job.notBefore), lt(job.notBefore, sql`now()`)),
            executionAuthorized,
          ),
        )
        .orderBy(priority, begun, job.createdAt, job.id)
        .limit(1)
        .for("update", { skipLocked: true });
      if (!next) continue;
      const [row] = await tx
        .select()
        .from(job)
        .where(own(job, by.organizationId, next.id));
      if (!row) continue;
      const [chosen] = await tx
        .select({ agent, connection: modelConnection })
        .from(agent)
        .leftJoin(modelConnection, own(modelConnection, agent.organizationId, agent.connectionId))
        .where(own(agent, w.organizationId, row.agentId));
      const problem = await requesterProblem(tx, row, target.visibility);
      if (problem) {
        await moveJob(w, row, "hold", "held", { reason: problem }, system);
        continue;
      }
      // Like setNode, take the node after the job. Recheck placement and capacity under the lock.
      const [current] = await tx
        .select({ node, pool })
        .from(node)
        .innerJoin(pool, own(pool, node.organizationId, node.poolId))
        .where(and(eq(node.id, by.id), eq(node.organizationId, by.organizationId)))
        .for("update", { of: node });
      if (!current) return null;
      current.node = await settleNow(w, current.node);
      const [used] = await tx
        .select({ n: count() })
        .from(attempt)
        .where(and(eq(attempt.nodeId, by.id), eq(attempt.organizationId, by.organizationId), live));
      const told = await heard(tx, row);
      const signIns = await signInsOf(tx, by.organizationId, by.id);
      // A message that came meanwhile is work for the agent after all.
      const news = row.nextReason === "publish" && (await messagesAfter(tx, row, told)).length > 0;
      const check = eligibility(target, chosen!, news ? { ...row, nextReason: "answer" } : row, {
        machines: [{ ...current, running: used!.n }],
        running: now!.n,
        budget,
        floor,
        signIns,
      });
      if (check.problem) {
        if (!budget(row.projectId, chosen!))
          await moveJob(w, row, "hold", "held", { reason: check.problem }, system);
        continue;
      }
      if (check.wait) continue;
      const services = [
        ...(chosen!.agent.connectionId && row.nextReason !== "publish"
          ? [{ kind: "model" as const, key: chosen!.agent.connectionId }]
          : []),
        { kind: "host" as const, key: hostKey(target) },
      ].map((service) => ({ ...service, organizationId: by.organizationId }));
      if (!(await takeProbe(tx, hub.config, services, row.id))) continue;
      return assign(
        hub,
        w,
        current.node,
        { ...target, policy: applyFloor(target.policy, floor) },
        row,
        chosen!,
        {
          told,
          signIns,
          publishOnly: row.nextReason === "publish" && !news,
          helperProblem: (helper) =>
            credentialProblem(
              helper.agent,
              helper.connection,
              row,
              applyFloor(target.policy, floor),
            ) ??
            budget(row.projectId, helper)?.text ??
            null,
        },
      );
    }
    return null;
  });
}

/** People's input up to here has reached an agent of this job. */
async function heard(tx: Executor, row: JobRow): Promise<number> {
  if (!row.generation) return 0;
  const [last] = await tx
    .select({ acked: attempt.inputAcked })
    .from(attempt)
    .where(
      and(
        eq(attempt.organizationId, row.organizationId),
        eq(attempt.jobId, row.id),
        eq(attempt.generation, row.generation),
      ),
    );
  return last?.acked ?? 0;
}

async function assign(
  hub: Hub,
  w: Write,
  by: NodeRow,
  target: typeof project.$inferSelect,
  row: JobRow,
  chosen: {
    agent: typeof agent.$inferSelect;
    connection: typeof modelConnection.$inferSelect | null;
  },
  {
    told,
    signIns,
    publishOnly,
    helperProblem,
  }: {
    told: number;
    /** Those of this machine. */
    signIns: SignIns;
    publishOnly: boolean;
    helperProblem: Parameters<typeof grantHelpers>[2]["problem"];
  },
): Promise<Assignment> {
  const leaseToken = newSecret("lease");
  const attemptId = newId("att");
  const generation = row.generation + 1;
  const minutes = chosen.agent.maxMinutes;
  const deadline = new Date(Date.now() + minutes * 60_000);
  const messages = generation > 1 || row.lastInputSeq > 0 ? await messagesAfter(w.tx, row, 0) : [];
  // firstPrompt bounds message history at 30,000 characters. Deliver the rest whole by polling.
  let room = 30_000;
  const overflow = messages.findIndex(({ from, text }, i) => {
    room -= from.length + 2 + text.length + (i ? 2 : 0);
    return room < 0;
  });
  const inputCursor = overflow < 0 ? row.lastInputSeq : messages[overflow]!.seq - 1;
  if (overflow >= 0) messages.length = overflow;
  // What an agent heard after its conversation was last saved it has to hear again.
  const known = Math.min(told, (generation > 1 ? await sessionKnows(w, row) : null) ?? told);
  const activity = await sinceCheckpoint(w, row);
  const answers = generation > 1 ? await answersOf(w, row) : [];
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
    prompted: inputCursor,
    // Until the engine runs, nothing of the prompt has reached an agent.
    inputAcked: told,
  });
  const to = {
    attemptId,
    jobId: row.id,
    reason: row.nextReason,
    hostsLimited: target.policy.allowedHosts != null || by.machine.hostsLimited === true,
    signIns,
  };
  const access = publishOnly
    ? { gateway: null, environment: {}, signIn: undefined }
    : await grantModelAccess(hub, w, { ...to, ...chosen });
  const { helpers, missing, plans } = await grantHelpers(hub, w, {
    ...to,
    // A reviewer judges by itself.
    ids: row.sourceKind === "review" || publishOnly ? [] : chosen.agent.helpers,
    installed: by.machine.harnesses.map((h) => h.id),
    problem: helperProblem,
    plan: access.signIn ? chosen.connection : null,
  });
  if (plans.length)
    await w.tx
      .update(attempt)
      .set({ plans })
      .where(own(attempt, w.organizationId, attemptId));
  const { harnesses } = by.machine;
  const agents = publishOnly
    ? []
    : assignedVersions(
        by,
        [chosen.agent.codingTool, ...helpers.map((h) => h.harness)].filter(
          (id) => !harnesses.some((h) => h.id === id && !h.installed),
        ),
      );
  if (agents.length)
    await w.tx
      .update(attempt)
      .set({ agents: Object.fromEntries(agents.map((a) => [a.id, a.version])) })
      .where(own(attempt, w.organizationId, attemptId));
  await log(w, saved, [
    {
      type: "assigned",
      data: {
        nodeId: by.id,
        machine: by.name,
        attemptId,
        reason: row.nextReason,
        ...(missing.length && { missingHelpers: missing }),
        ...(agents.length && { agents: agents.map(({ id, version }) => ({ id, version })) }),
      },
    },
  ]);
  const { codingTool, model, options, runtimeMode } = chosen.agent;
  const guidance = row.authority === "lictory" ? await guidanceFor(hub, w, row.id) : null;
  return {
    attemptId,
    leaseToken,
    generation,
    job: {
      id: row.id,
      name: jobName(target.key, row.number),
      title: row.title,
      named: row.named,
      ...(row.sourceKind === "review" && {
        readOnly: true,
        reviewHeadSha: row.sourceKey!.split(":")[1]!,
      }),
      ...(row.readOnly && { readOnly: true }),
      ...(row.authority === "lictory" && { awaitsVerdict: true }),
      prompt:
        row.sourceKind === "review"
          ? row.task
          : firstPrompt({ project: target, job: saved, guidance, activity, messages, answers }),
      continuation:
        generation > 1 && row.sourceKind !== "review"
          ? continuation({
              job: saved,
              activity,
              messages: messages.filter((m) => m.seq > known),
              answers: answers.filter((a) => a.seq > known),
            })
          : null,
      ...(publishOnly && { publishOnly }),
      trailers: await trailers(w, row, target.key, chosen.agent),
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
      ...(row.authority === "shift" && !takesPush(hub, target) && { patchOnly: true }),
      ...(row.sourceKind === "pull"
        ? { shared: true }
        : !row.startedAt &&
          row.authority === "shift" &&
          !row.readOnly &&
          row.sourceKind !== "review" && {
            fresh: true,
            ...(row.baseSha && { baseSha: row.baseSha }),
          }),
      ...(await savedWork(w, row)),
      branchSha: await lastBranch(w, row),
      setupCommand: target.setupCommand,
      setupBranch: target.defaultBranch,
    },
    profile: { harness: codingTool, model, options, runtimeMode, helpers, ...access },
    environment: withLictory(
      hub,
      row,
      attemptId,
      await assignEnvironment(w.tx, hub.config, target),
    ),
    agents,
    secretIds: await secretIdsFor(w.tx, target, chosen.agent.id),
    allowedHosts: target.policy.allowedHosts ?? null,
    inputCursor,
    deadline: deadline.toISOString(),
    maxSeconds: minutes * 60,
    parkSeconds: hub.config.SHIFT_PARK_SECONDS,
  };
}

/** What people answered, for an agent that does not remember having asked. */
async function answersOf(w: Write, row: JobRow): Promise<Answered[]> {
  const rows = await w.tx
    .select({ request: jobRequest, seq: jobInput.seq, by: user.name })
    .from(jobRequest)
    .innerJoin(
      jobInput,
      and(
        eq(jobInput.organizationId, jobRequest.organizationId),
        eq(jobInput.jobId, jobRequest.jobId),
        eq(jobInput.kind, "answer"),
        sql`${jobInput.data}->>'request' = ${jobRequest.id}`,
      ),
    )
    .leftJoin(user, eq(user.id, jobRequest.answeredBy))
    .where(
      and(
        eq(jobRequest.organizationId, w.organizationId),
        eq(jobRequest.jobId, row.id),
        eq(jobRequest.state, "answered"),
        // A permission an agent used is spent. One given while no agent was there is news.
        or(eq(jobRequest.kind, "question"), jobRequest.carried),
      ),
    )
    .orderBy(asc(jobInput.seq));
  return rows.map(({ request, seq, by }) => ({
    seq,
    title: request.title,
    detail: request.detail,
    decision: request.answer!.decision,
    text:
      [
        ...request.options
          .filter((o) => request.answer!.optionIds.includes(o.id))
          .map((o) => o.label),
        request.answer!.text,
      ]
        .filter(Boolean)
        .join(". ") || null,
    from: by ?? request.answeredName ?? "Someone",
  }));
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
    // Check the database clock after both locks. Recovery may not have swept an expired lease yet:
    // then the attempt is still this node's, and its next heartbeat holds it again.
    const [clock] = await w.tx
      .select({
        held: sql<boolean>`${held!.leaseExpiresAt.toISOString()}::timestamptz > clock_timestamp()`,
      })
      .from(job)
      .where(
        and(eq(job.organizationId, by.organizationId), eq(job.id, row.id), executionAuthorized),
      );
    if (!clock) throw lost();
    if (!clock.held)
      throw new ProtocolError(
        "unavailable",
        "The hub has not heard from this machine for too long. Send a heartbeat first.",
      );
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
      .set({ state: "running", startedAt: sql`now()`, startSha: input.branchSha ?? null })
      .where(own(attempt, w.organizationId, held.id));
    await moveJob(w, row, "start", "running", {
      startedAt: row.startedAt ?? new Date(),
      baseSha: row.baseSha ?? input.baseSha,
    });
    if (input.resumeSha && input.resumeSha === row.checkpointSha && held.reason === "recovery") {
      const [saved] = await w.tx
        .select({ at: jobEvent.at })
        .from(jobEvent)
        .where(
          and(
            eq(jobEvent.organizationId, w.organizationId),
            eq(jobEvent.jobId, row.id),
            eq(jobEvent.type, "checkpoint"),
            sql`${jobEvent.data}->>'sha'=${input.resumeSha}`,
          ),
        )
        .orderBy(sql`${jobEvent.seq} desc`)
        .limit(1);
      if (saved)
        await log(w, row, [
          { type: "status", data: { phase: "working", resumedAt: saved.at.toISOString() } },
        ]);
    }
    // It read the repository, so the code host answers.
    const [from] = await w.tx
      .select({ id: project.id, connectionId: project.connectionId })
      .from(project)
      .where(and(eq(project.id, row.projectId), eq(project.organizationId, w.organizationId)));
    await closeBreaker(w, "host", hostKey(from!));
  });

const acknowledged = (reason: string) => new ProtocolError("invalid", reason);
function readEvent(event: NodeEvent): NodeEvent {
  const bounded = event.type === "request" ? wholeRequest(event.data) : boundEvent(event.data);
  if (!bounded)
    throw acknowledged("This request is too large to approve safely. Send a smaller action.");
  const parsed = nodeEventData[event.type].safeParse(bounded);
  if (!parsed.success)
    throw acknowledged(
      `Event ${event.seq} (${event.type}) is not valid: ${parsed.error.issues[0]?.message}`,
    );
  const agent = eventAgent.safeParse(event.data.agent);
  return { ...event, data: { ...parsed.data, ...(agent.success && { agent: agent.data }) } };
}

const ofModels = ({ type, data }: NodeEvent) =>
  (type === "error" && (!!data.signInRefused || /\bAPI\b/i.test(String(data.message)))) ||
  (type === "message" && /^\s*API Error\b/.test(String(data.text)));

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
        // Its models are closed to an agent that has to stop. What it says of that is no news.
        (held.stopping ? fresh.filter((e) => !ofModels(e)) : fresh).map((e) => ({
          type: e.type,
          data:
            e.type === "error" &&
            !e.data.agent &&
            !e.data.signInRefused &&
            held.trouble &&
            /\bAPI\b/i.test(String(e.data.message))
              ? { message: held.trouble.text, detail: e.data.message, retryable: true }
              : e.data,
          at: new Date(e.at),
        })),
      );
      await w.tx
        .update(attempt)
        .set({ acceptedSeq: acked })
        .where(own(attempt, w.organizationId, held.id));
    }
    if (input.usage) await recordCodingToolUsage(w, row, held, input.usage);
    await followEvents(hub, w, row, held, fresh);
    if (fresh.length) await w.notify("log", row.id, row.projectId);
    return { acked };
  });

/** Lets the log change the job: open requests, checkpoints, idle and working. */
async function followEvents(
  hub: Hub,
  w: Write,
  row: JobRow,
  held: AttemptRow,
  events: NodeEvent[],
): Promise<void> {
  const set: Partial<JobRow> = {};
  let turn: "idle" | "done" | "failed" | "working" | null = null;
  let stopped = false;
  for (const event of events) {
    if (event.type === "checkpoint") {
      const data = event.data as { ref: string; sha: string };
      // A node names only refs of its own job and generation, so it cannot point a later one elsewhere.
      if (data.ref.startsWith(checkpointPrefix(row.id, held.generation))) {
        await dropWork(w, row);
        Object.assign(set, {
          checkpointRef: data.ref,
          checkpointSha: data.sha,
          // Whatever happened before, it got further.
          ...(data.sha !== row.checkpointSha && { recoveries: 0 }),
        });
      }
    }
    // Its job was taken away. What it saves still counts, and nothing else.
    if (held.stopping) continue;
    if (event.type === "status") {
      const { phase, failed, done } = event.data as {
        phase: string;
        failed?: boolean;
        done?: number;
      };
      if (phase === "idle") turn = failed ? "failed" : done === undefined ? "idle" : "done";
      if (phase === "working") turn = "working";
      stopped = ["publishing", "saving", "preparing", "setup"].includes(phase);
    }
    if (event.type === "error" && event.data.signInRefused && !event.data.agent)
      held.trouble = await signInRefused(hub, w, held, row.agentId, String(event.data.message));
    if (event.type === "undelivered") await undelivered(w, row, held, Number(event.data.input));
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
      if (expired) {
        await w.notify("request", expired.id, row.projectId);
        await deliverHeld(w, row);
      }
    }
    if (event.type === "request") {
      const data = event.data as {
        requestId: string;
        kind: "permission" | "question";
        title: string;
        detail?: string;
        action?: unknown;
        options: { id: string; label: string }[];
        multiple?: true;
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
          multiple: data.multiple ?? false,
        })
        .onConflictDoNothing()
        .returning({ id: jobRequest.id });
      if (!added && row.authority === "lictory")
        throw acknowledged("A request ID cannot be reused in one attempt. Send a new ID.");
      if (added && !(await answerAgain(w, row, held, id)))
        await w.notify("request", id, row.projectId);
    }
  }
  if (turn === "idle" || turn === "done") await signInWorked(w, held.id, row.agentId);
  const [open] = await w.tx
    .select({ n: count() })
    .from(jobRequest)
    .where(
      and(
        eq(jobRequest.organizationId, w.organizationId),
        eq(jobRequest.jobId, row.id),
        eq(jobRequest.state, "open"),
      ),
    );
  if (turn === "failed" && held.trouble && !open!.n) {
    // The work is saved. It goes on when the model does.
    await giveBack(hub, w, Object.keys(set).length ? await saveJob(w, row, set) : row, held, {
      state: "released",
      ...because(held.trouble),
    });
    return;
  }
  const waits =
    open!.n > 0
      ? "Needs an answer."
      : turn === "done"
        ? "Lictory decides whether it is done."
        : turn === "idle" || turn === "failed"
          ? "Waiting for a message."
          : null;
  if (stopped || (turn === "working" && !waits && held.clockStoppedAt))
    await w.tx
      .update(attempt)
      .set(stopped ? clockStops : clockRuns)
      .where(own(attempt, w.organizationId, held.id));
  if (waits && jobMachine.allows(row.state, "wait")) {
    await w.tx
      .update(attempt)
      .set({ state: "waiting", ...clockStops })
      .where(own(attempt, w.organizationId, held.id));
    await moveJob(w, row, "wait", "waiting", { ...set, wait: { on: "person", text: waits } });
  } else if (!waits && turn === "working" && jobMachine.allows(row.state, "proceed")) {
    await w.tx
      .update(attempt)
      .set({ state: "running", ...clockRuns })
      .where(own(attempt, w.organizationId, held.id));
    await moveJob(w, row, "proceed", "running", set);
  } else if (Object.keys(set).length) await saveJob(w, row, set);
}
const clockStops = {
  clockStoppedAt: sql`coalesce(${attempt.clockStoppedAt}, clock_timestamp())`,
};
const because = ({ on, text, until, connectionId }: Wait) => ({
  // Another machine may be signed in.
  ...(on === "sign_in" ? { cause: "provider" as const, elsewhere: true } : { cause: on as Cause }),
  text,
  ...(until && { until }),
  ...(connectionId && { connectionId }),
});

/** The engine refused what a person sent. An answer opens its question again; a message stands in the log as not delivered. */
async function undelivered(w: Write, row: JobRow, held: AttemptRow, seq: number): Promise<void> {
  const [input] = await w.tx
    .select()
    .from(jobInput)
    .where(
      and(
        eq(jobInput.organizationId, w.organizationId),
        eq(jobInput.jobId, row.id),
        eq(jobInput.seq, seq),
        eq(jobInput.kind, "answer"),
      ),
    );
  if (!input) return;
  const [opened] = await w.tx
    .update(jobRequest)
    .set({
      state: "open",
      answer: null,
      answeredBy: null,
      answeredName: null,
      answeredAt: null,
      carried: false,
    })
    .where(
      and(
        eq(jobRequest.organizationId, w.organizationId),
        eq(jobRequest.jobId, row.id),
        eq(jobRequest.generation, held.generation),
        eq(jobRequest.externalId, String(input.data.requestId)),
        inArray(jobRequest.state, [...requestMachine.steps.reopen.from]),
      ),
    )
    .returning({ id: jobRequest.id });
  if (opened) await w.notify("request", opened.id, row.projectId);
}

/**
 * Someone answered while no agent was there, and the next one asks exactly the same. The decision is
 * theirs and still stands, once, if they may still make it.
 */
async function answerAgain(w: Write, row: JobRow, held: AttemptRow, id: string): Promise<boolean> {
  const mine = and(eq(jobRequest.organizationId, w.organizationId), eq(jobRequest.jobId, row.id));
  const [asked] = await w.tx
    .select()
    .from(jobRequest)
    .where(and(mine, eq(jobRequest.id, id)));
  const earlier = await w.tx
    .select()
    .from(jobRequest)
    .where(
      and(
        mine,
        jobRequest.carried,
        eq(jobRequest.state, "answered"),
        eq(jobRequest.kind, asked!.kind),
        eq(jobRequest.title, asked!.title),
        sql`${jobRequest.detail} is not distinct from ${asked!.detail}`,
      ),
    )
    .orderBy(asc(jobRequest.createdAt));
  const same = earlier.find(
    (e) =>
      isDeepStrictEqual(e.action, asked!.action) && isDeepStrictEqual(e.options, asked!.options),
  );
  // Lictory asked whether its person may when they answered.
  if (same && row.authority === "lictory") {
    await w.tx
      .update(jobRequest)
      .set({ carried: false })
      .where(and(mine, eq(jobRequest.id, same.id)));
    const by = { kind: "system" as const, id: "lictory", name: same.answeredName ?? "Lictory" };
    await answerLocked(w, row, id, same.answer!, by);
    return true;
  }
  if (!same?.answeredBy) return false;
  const person = await loadPerson(w.tx, w.organizationId, same.answeredBy);
  if (!person) return false;
  const allowed = await requireProject(w.tx, person, row.projectId, "answerRequest").then(
    () => true,
    () => false,
  );
  if (!allowed) return false;
  await w.tx
    .update(jobRequest)
    .set({ carried: false })
    .where(and(mine, eq(jobRequest.id, same.id)));
  await answerLocked(w, row, id, same.answer!, actor(person));
  return true;
}
export const checkpointPrefix = (jobId: string, generation: number) =>
  `refs/lictory-shift/${jobId}/${generation}/`;

/** What the coding tool says it used, as a running total. Counted only when the gateway does not meter the calls. */
async function recordCodingToolUsage(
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
        eq(usageRecord.source, "codingTool"),
      ),
    );
  const before = prior.find((r) => r.today)?.usage;
  const id = before?.id ?? newId("codingTool");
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
      source: "codingTool",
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
      await w.tx
        .update(attempt)
        .set({ inputAcked: after })
        .where(own(attempt, w.organizationId, held.id));
    const rows = await w.tx
      .select()
      .from(jobInput)
      .where(
        and(
          eq(jobInput.organizationId, row.organizationId),
          eq(jobInput.jobId, row.id),
          gt(jobInput.seq, after),
          sql`${jobInput.data}->>'workspaceAttempt' is distinct from ${attemptId}`,
          not(isHeld),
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

async function blame(w: Write, row: JobRow, held: AttemptRow) {
  const [lead] = await w.tx
    .select({ tool: agent.codingTool })
    .from(agent)
    .where(own(agent, w.organizationId, row.agentId));
  return blameVersion(w, held, lead!.tool);
}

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
      const reads = row.readOnly || row.sourceKind === "review";
      if (input.pushed && (reads || input.pushed.branch !== row.branch))
        throw new ProtocolError("invalid", "The pushed branch is not this job's branch.");
      if (input.usage) await recordCodingToolUsage(w, row, held, input.usage);
      if (held.stopping) return stopped(w, row);
      const cause = input.outcome === "failed" ? (input.cause ?? "agent") : null;
      if (cause && passes(cause))
        return giveBack(hub, w, row, held, { state: "released", cause, text: input.error ?? "" });
      if (cause === "agent" && held.trouble)
        return giveBack(hub, w, row, held, { state: "released", ...because(held.trouble) });
      if (input.outcome === "completed" && held.reason !== "publish")
        await signInWorked(w, held.id, row.agentId);
      const blamed = input.neverBegan && (await blame(w, row, held));
      if (blamed)
        return giveBack(hub, w, row, held, { state: "released", cause: "node", text: blamed });
      await endAttempt(w, row, input.outcome, input.error, { cause });
      // A message that arrived while the agent was finishing is not lost: the agent goes back for it.
      const unread =
        input.outcome === "completed"
          ? await messagesAfter(w.tx, row, Math.max(held.inputAcked, held.prompted))
          : [];
      if (input.pushed) await recordPushed(w, row, input.pushed, input.publication);
      await recordPublication(w, row, held, input);
      const done = await moveJob(w, row, "finish", input.outcome, {
        ...namedBy(row, input.title),
        summary: row.sourceKind === "review" ? input.summary : (input.summary ?? row.summary),
        error: input.error,
        cause,
        recoveries: 0,
        ...(input.outcome === "completed" &&
          row.sourceKind !== "review" &&
          ["none", "unchanged"].includes(input.publication ?? "") && {
            reason: withoutChange(row, input.summary) ?? "No changes",
          }),
      });
      if (input.moved && row.sourceKind === "pull" && jobMachine.allows(done.state, "revive")) {
        // Its people go on while the agent works. From their newest commit, with its work beside it.
        const [p] = await w.tx
          .select()
          .from(project)
          .where(own(project, w.organizationId, row.projectId));
        if (!(await repairsSpent(w, p!, done))) {
          // First a look at the host: they may have closed it, moved it or taken the label off.
          await w.enqueue("change.refresh", `moved:${attemptId}`, { jobId: row.id });
          const set = {
            nextReason: "retry",
            handoff: input.error,
            error: null,
            notBefore: new Date(Date.now() + 20_000),
          } as const;
          await moveJob(
            w,
            done,
            "revive",
            "queued",
            { ...set, followUps: done.followUps + 1 },
            system,
          );
          return;
        }
      }
      if (unread.some((m) => m.workspaceAttempt !== held.id))
        await moveJob(w, done, "followUp", "queued", {
          nextReason: "follow_up",
          handoff: null,
        });
      else if (
        row.authority === "shift" &&
        (input.outcome === "completed" || ["review", "pull"].includes(row.sourceKind))
      )
        await w.enqueue("job.finished", `finished:${attemptId}`, { jobId: row.id });
    },
    (held) =>
      held.state === input.outcome || held.stopping ? (null as unknown as void) : undefined,
  );

/** The first name an agent gives stays, so a change keeps its name. One a person gave always does. */
const namedBy = (row: JobRow, title: string | null | undefined) =>
  !row.named && title?.trim() ? { title: title.trim(), named: true } : {};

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
    async (w, row, held) => {
      if (input.parked && !held.stopping && jobMachine.allows(row.state, "requeue")) {
        await endAttempt(w, row, "released", null, { keepRequests: true });
        // Whoever spoke while it was being saved had it going again.
        if (row.state === "waiting") await park(w, row, held);
        else await wakeParked(w, row, "answer");
        return;
      }
      if (input.done) {
        await recordPublication(w, row, held, { publication: "kept" });
        row = await saveJob(w, row, {
          ...namedBy(row, input.done.title),
          summary: input.done.summary ?? row.summary,
        });
      }
      const blamed =
        input.neverBegan &&
        !held.trouble &&
        !(input.cause && passes(input.cause)) &&
        (await blame(w, row, held));
      if (blamed)
        return giveBack(hub, w, row, held, { state: "released", cause: "node", text: blamed });
      await giveBack(hub, w, row, held, {
        state: "released",
        cause: input.cause ?? null,
        text: input.reason,
        done: !!input.done,
        // The machine only guesses that it was the hub. We know what its model said last.
        ...(input.cause === "hub" && held.trouble && because(held.trouble)),
      });
    },
    (held) => (held.state === "released" || held.stopping ? (null as unknown as void) : undefined),
  );
