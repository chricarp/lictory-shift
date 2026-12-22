import {
  harnesses,
  jobMachine,
  jobStates,
  ONLINE_SECONDS,
  type ChangeState,
  type JobState,
} from "@lictory/shift-contracts";
import type { JobDetail, JobEventView, JobView, RequestView } from "@lictory/shift-contracts/api";
import { and, asc, desc, eq, gt, inArray, lt, or, sql, type SQL } from "drizzle-orm";
import { user } from "../db/auth-schema.ts";
import {
  attempt,
  change,
  evidence,
  job,
  jobEvent,
  jobRequest,
  node,
  pool,
  profile,
  project,
  projectMember,
} from "../db/schema.ts";
import { projectCapabilitiesOf, readableProjects, type Principal } from "./access.ts";
import { notFound, type Hub } from "./core.ts";
import { gates } from "./gates.ts";
import { jobName } from "./jobs.ts";

const iso = (date: Date | null) => date?.toISOString() ?? null;
const openRequests = sql<number>`(select count(*)::int from job_request r where r.job_id = ${job.id} and r.state = 'open')`;

async function load(
  hub: Hub,
  principal: Principal,
  where: SQL | undefined,
  limit: number,
  oldestFirst = false,
) {
  const rows = await hub.db
    .select({
      job,
      project,
      change,
      profile,
      openRequests,
      requesterName: user.name,
      node: { id: node.id, name: node.name },
      projectRunning: sql<number>`(select count(*)::int from job r where r.project_id = ${job.projectId} and r.state in ('assigned','running','waiting'))`,
    })
    .from(job)
    .innerJoin(project, eq(project.id, job.projectId))
    .innerJoin(change, eq(change.jobId, job.id))
    .innerJoin(profile, eq(profile.id, job.profileId))
    .leftJoin(user, eq(user.id, job.requestedBy))
    .leftJoin(attempt, and(eq(attempt.jobId, job.id), eq(attempt.generation, job.generation)))
    .leftJoin(node, eq(node.id, attempt.nodeId))
    .where(
      and(eq(job.organizationId, principal.organizationId), readableProjects(principal), where),
    )
    .orderBy(oldestFirst ? asc(job.createdAt) : desc(job.createdAt), desc(job.id))
    .limit(limit);
  const heads = rows.filter((r) => r.change.headSha);
  const proof = heads.length
    ? await hub.db
        .select()
        .from(evidence)
        .where(
          or(
            ...heads.map((r) =>
              and(eq(evidence.jobId, r.job.id), eq(evidence.headSha, r.change.headSha!)),
            ),
          ),
        )
    : [];
  const waiting = rows.some((r) => r.job.state === "queued")
    ? await fleetFacts(hub, principal.organizationId)
    : null;
  return rows.map((row) => {
    const { job: j, project: p, change: c } = row;
    const gate = gates({
      state: c.state,
      headSha: c.headSha,
      files: c.files,
      evidence: proof.filter((e) => e.jobId === j.id),
      policy: p.policy,
    });
    const view: JobView = {
      id: j.id,
      name: jobName(p.key, j.number),
      title: j.title,
      state: j.state,
      reason: j.reason ?? (j.state === "queued" && waiting ? queueReason(row, waiting) : null),
      projectId: j.projectId,
      interactive: j.interactive,
      priority: j.priority,
      authority: j.authority,
      source: { kind: j.sourceKind, url: j.sourceUrl, label: j.sourceLabel },
      requestedBy: j.requestedBy
        ? { id: j.requestedBy, name: row.requesterName ?? "Former member" }
        : null,
      profile: {
        id: row.profile.id,
        name: row.profile.name,
        harness: row.profile.harness,
        model: row.profile.model,
      },
      node: row.node?.id ? row.node : null,
      generation: j.generation,
      openRequests: row.openRequests,
      change: {
        state: c.state,
        branch: j.branch,
        headSha: c.headSha,
        number: c.number,
        url: c.url,
        checks: gate.checks,
        review: gate.review,
        blockers: c.state === "open" ? gate.blockers : [],
        mergedSha: c.mergedSha,
        problem: c.problem,
      },
      usage: {
        inputTokens: j.inputTokens,
        cachedInputTokens: j.cachedInputTokens,
        outputTokens: j.outputTokens,
        costMicroUsd: j.costMicroUsd,
      },
      createdAt: iso(j.createdAt)!,
      startedAt: iso(j.startedAt),
      endedAt: iso(j.endedAt),
      updatedAt: iso(j.updatedAt)!,
    };
    return { view, row };
  });
}
type Loaded = Awaited<ReturnType<typeof load>>[number]["row"];

async function fleetFacts(hub: Hub, organizationId: string) {
  return hub.db
    .select({
      poolId: node.poolId,
      isDefault: pool.isDefault,
      poolName: pool.name,
      projectIds: pool.projectIds,
      machine: node.machine,
      running: sql<number>`(select count(*)::int from attempt a where a.node_id = ${node.id} and a.state in ('assigned','running','waiting'))`,
    })
    .from(node)
    .innerJoin(pool, eq(pool.id, node.poolId))
    .where(
      and(
        eq(node.organizationId, organizationId),
        eq(node.state, "active"),
        gt(node.lastSeenAt, sql`now() - ${sql.raw(`interval '${ONLINE_SECONDS} seconds'`)}`),
      ),
    );
}
/** The first thing that keeps a queued job from starting. */
function queueReason(
  {
    job: j,
    project: p,
    profile: f,
    projectRunning,
  }: Pick<Loaded, "job" | "project" | "profile" | "projectRunning">,
  nodes: Awaited<ReturnType<typeof fleetFacts>>,
): string {
  if (p.pausedAt) return "The project is paused.";
  if (projectRunning >= p.policy.maxConcurrentJobs)
    return `The project already runs ${projectRunning} of ${p.policy.maxConcurrentJobs} jobs.`;
  const inPool = nodes.filter(
    (n) =>
      (f.poolId ? n.poolId === f.poolId : n.isDefault) &&
      (!n.projectIds || n.projectIds.includes(p.id)),
  );
  if (!inPool.length) return "No node is online in this pool.";
  const able = inPool.filter(
    (n) => f.harness === "acp" || n.machine.harnesses.some((h) => h.id === f.harness),
  );
  if (!able.length) return `No online node has ${harnesses[f.harness].label}.`;
  if (able.every((n) => n.running >= n.machine.slots)) return "Every node is busy.";
  if (j.notBefore && j.notBefore > new Date()) return "Starts again in a moment.";
  return "Starting soon.";
}

export type JobFilter = {
  projectId?: string;
  states?: JobState[];
  changes?: ChangeState[];
  before?: string;
  limit?: number;
  search?: string;
  mine?: boolean;
};
export async function listJobs(
  hub: Hub,
  principal: Principal,
  filter: JobFilter = {},
): Promise<{ jobs: JobView[]; next: string | null }> {
  const limit = Math.min(filter.limit ?? 50, 100);
  let before: SQL | undefined;
  if (filter.before) {
    const [cursor] = await hub.db
      .select({ id: job.id, createdAt: job.createdAt })
      .from(job)
      .where(and(eq(job.id, filter.before), eq(job.organizationId, principal.organizationId)));
    // Compared in the database, whose microseconds a JavaScript date loses.
    if (cursor)
      before = sql`(${job.createdAt}, ${job.id}) < (select created_at, id from job where id = ${cursor.id})`;
  }
  const term = filter.search?.trim().replace(/[\\%_]/g, "\\$&");
  const rows = await load(
    hub,
    principal,
    and(
      filter.projectId ? eq(job.projectId, filter.projectId) : undefined,
      filter.states?.length ? inArray(job.state, filter.states) : undefined,
      filter.changes?.length ? inArray(change.state, filter.changes) : undefined,
      filter.mine && principal.kind === "person"
        ? eq(job.requestedBy, principal.userId)
        : undefined,
      term
        ? sql`(${job.title} ilike ${`%${term}%`} or ${project.key} || '-' || ${job.number} ilike ${`${term}%`})`
        : undefined,
      before,
    ),
    limit + 1,
  );
  return {
    jobs: rows.slice(0, limit).map((r) => r.view),
    next: rows.length > limit ? rows[limit - 1]!.view.id : null,
  };
}
export const runningStates = jobStates.filter((s) => jobMachine.allows(s, "cancel"));

export async function readJob(hub: Hub, principal: Principal, id: string): Promise<JobDetail> {
  const [found] = await load(hub, principal, eq(job.id, id), 1);
  if (!found) throw notFound("job");
  const attempts = await hub.db
    .select({ attempt, node: node.name })
    .from(attempt)
    .innerJoin(node, eq(node.id, attempt.nodeId))
    .where(eq(attempt.jobId, id))
    .orderBy(asc(attempt.generation));
  const { job: j, project: p } = found.row;
  const [added] =
    principal.kind === "person"
      ? await hub.db
          .select({ role: projectMember.role })
          .from(projectMember)
          .where(and(eq(projectMember.projectId, p.id), eq(projectMember.userId, principal.userId)))
      : [];
  const may = projectCapabilitiesOf(principal, p.id, {
    visibility: p.visibility,
    memberRole: added?.role ?? null,
  });
  const steerable = jobMachine
    .available(j.state)
    .filter(
      (s) =>
        (j.authority === "shift" || !["followUp", "retry"].includes(s)) &&
        (s !== "followUp" || !["merged", "merging"].includes(found.row.change.state)),
    );
  return {
    ...found.view,
    task: j.task,
    summary: j.summary,
    error: j.error,
    attempts: attempts.map(({ attempt: a, node: name }) => ({
      id: a.id,
      generation: a.generation,
      state: a.state,
      reason: a.reason,
      node: name,
      startedAt: iso(a.startedAt),
      endedAt: iso(a.endedAt),
      error: a.error,
    })),
    steps: [
      ...(may.includes("steerJob") ? steerable : []),
      ...(may.includes("openWorkspace") && jobMachine.allows(j.state, "finish")
        ? [
            ...(hub.config.SHIFT_WORKSPACE_DOMAIN &&
            j.sourceKind !== "review" &&
            principal.kind === "person" &&
            !principal.token
              ? ["openWorkspace"]
              : []),
            ...(j.interactive ? ["finish"] : []),
          ]
        : []),
      ...(may.includes("mergeChange") &&
      j.authority === "shift" &&
      found.view.change.state === "open"
        ? ["merge", "approve"]
        : []),
    ],
  };
}

export async function readJobEvents(
  hub: Hub,
  principal: Principal,
  id: string,
  range: { after?: number; before?: number; limit?: number },
): Promise<JobEventView[]> {
  const [visible] = await hub.db
    .select({ id: job.id })
    .from(job)
    .innerJoin(project, eq(project.id, job.projectId))
    .where(and(eq(job.id, id), readableProjects(principal)));
  if (!visible) throw notFound("job");
  const limit = Math.min(range.limit ?? 200, 500);
  const newest = range.after === undefined;
  const rows = await hub.db
    .select()
    .from(jobEvent)
    .where(
      and(
        eq(jobEvent.jobId, id),
        range.after === undefined ? undefined : gt(jobEvent.seq, range.after),
        range.before === undefined ? undefined : lt(jobEvent.seq, range.before),
      ),
    )
    .orderBy(newest ? desc(jobEvent.seq) : asc(jobEvent.seq))
    .limit(limit);
  return (newest ? rows.toReversed() : rows).map((e) => ({
    seq: e.seq,
    generation: e.generation,
    type: e.type,
    at: e.at.toISOString(),
    data: e.data,
  }));
}

export async function listRequests(
  hub: Hub,
  principal: Principal,
  filter: { jobId?: string; open?: boolean } = {},
): Promise<RequestView[]> {
  const rows = await hub.db
    .select({ request: jobRequest, job, key: project.key, answeredBy: user.name })
    .from(jobRequest)
    .innerJoin(job, eq(job.id, jobRequest.jobId))
    .innerJoin(project, eq(project.id, job.projectId))
    .leftJoin(user, eq(user.id, jobRequest.answeredBy))
    .where(
      and(
        eq(jobRequest.organizationId, principal.organizationId),
        readableProjects(principal),
        filter.jobId ? eq(jobRequest.jobId, filter.jobId) : undefined,
        filter.open ? eq(jobRequest.state, "open") : undefined,
      ),
    )
    .orderBy(asc(jobRequest.createdAt))
    .limit(200);
  return rows.map(({ request: r, job: j, key, answeredBy }) => ({
    id: r.id,
    jobId: j.id,
    jobName: jobName(key, j.number),
    jobTitle: j.title,
    projectId: j.projectId,
    generation: r.generation,
    externalId: r.externalId,
    kind: r.kind,
    title: r.title,
    detail: r.detail,
    action: r.action ?? null,
    options: r.options,
    state: r.state,
    answer: r.answer,
    answeredBy: r.answeredBy ? { id: r.answeredBy, name: answeredBy ?? "Former member" } : null,
    createdAt: iso(r.createdAt)!,
  }));
}
