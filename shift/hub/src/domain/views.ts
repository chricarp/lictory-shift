import {
  type Wait,
  jobMachine,
  jobStates,
  type ChangeState,
  type JobState,
} from "@lictory/shift-contracts";
import {
  jobStep,
  type JobDetail,
  type JobEventView,
  type JobView,
  type RequestView,
} from "@lictory/shift-contracts/api";
import { localEvidence, localWarnings } from "@lictory/shift-contracts/evidence";
import { and, asc, desc, eq, gt, inArray, lt, or, sql, type SQL } from "drizzle-orm";
import { user } from "../db/auth-schema.ts";
import {
  attempt,
  change,
  job,
  jobEvent,
  jobRequest,
  node,
  modelConnection,
  agent,
  project,
  projectMember,
} from "../db/schema.ts";
import { projectCapabilitiesOf, readableProjects, type Principal } from "./access.ts";
import { notFound, type Hub, own } from "./core.ts";
import { mergeFacts, mergeReadiness, reviewState } from "./merge.ts";
import { availability } from "./eligibility.ts";
import { jobName } from "./jobs.ts";
import { mayPublish } from "./work.ts";

const iso = (date: Date | null) => date?.toISOString() ?? null;
const openRequests = sql<number>`(select count(*)::int from job_request r where r.organization_id=${job.organizationId} and r.job_id = ${job.id} and r.state = 'open')`;

export async function load(
  hub: Hub,
  principal: Principal,
  where: SQL | undefined,
  limit: number,
  first?: SQL,
) {
  const order = [
    ...(first ? [desc(first)] : []),
    sql`${job.createdAt} desc nulls last`,
    sql`${job.id} desc nulls last`,
  ];
  // Order narrow keys before joining machines, agents and the full task.
  const page = hub.db
    .select({ id: job.id })
    .from(job)
    .where(
      and(
        eq(job.organizationId, principal.organizationId),
        sql`${job.projectId}=any(array(select id from project where ${readableProjects(principal)}))`,
        where,
      ),
    )
    .orderBy(...order)
    .limit(limit)
    .as("page");
  const rows = await hub.db
    .select({
      job,
      project,
      change,
      agent,
      openRequests,
      requesterName: user.name,
      node: { id: node.id, name: node.name },
      connection: modelConnection,
      attemptEndedAt: attempt.endedAt,
      attemptHead: attempt.headSha,
      publication: attempt.publication,
      trouble: attempt.trouble,
    })
    .from(page)
    .innerJoin(job, and(eq(job.id, page.id), eq(job.organizationId, principal.organizationId)))
    .innerJoin(project, own(project, job.organizationId, job.projectId))
    .innerJoin(change, and(eq(change.organizationId, job.organizationId), eq(change.jobId, job.id)))
    .innerJoin(agent, own(agent, job.organizationId, job.agentId))
    .leftJoin(
      modelConnection,
      and(
        eq(modelConnection.id, agent.connectionId),
        eq(modelConnection.organizationId, principal.organizationId),
      ),
    )
    .leftJoin(user, eq(user.id, job.requestedBy))
    .leftJoin(
      attempt,
      and(
        eq(attempt.organizationId, job.organizationId),
        eq(attempt.jobId, job.id),
        eq(attempt.generation, job.generation),
      ),
    )
    .leftJoin(node, own(node, attempt.organizationId, attempt.nodeId))
    .orderBy(...order);
  const facts = await mergeFacts(
    hub.db,
    principal.organizationId,
    rows.map(({ job: j, project: p, change: c }) => ({ p, j, c })),
  );
  const queued = [
    ...new Set(rows.filter((r) => r.job.state === "queued").map((r) => r.project.id)),
  ];
  const check = queued.length ? await availability(hub.db, principal.organizationId, queued) : null;
  return rows.map((row) => {
    const { job: j, project: p, change: c } = row;
    const gate = mergeReadiness({ p, j, c }, facts, principal);
    let wait: Wait | null = j.state === "running" ? row.trouble : j.wait;
    if (j.state === "queued" && check) {
      const { problem, wait: delay } = check(p, row, j);
      const retry = j.notBefore && j.notBefore > new Date();
      wait = problem
        ? { on: "setup", text: problem }
        : retry && j.wait && j.wait.on !== "budget"
          ? j.wait
          : (delay ?? { on: "slot", text: "Waiting for a machine to take this job." });
    } else if (!wait && j.state === "waiting")
      wait = { on: "person", text: j.reason ?? "Waiting for a message." };
    else if (!wait && j.state === "held") wait = { on: "held", text: j.reason ?? "On hold." };
    const view: JobView = {
      id: j.id,
      name: jobName(p.key, j.number),
      title: j.title,
      state: j.state,
      wait,
      cause: j.cause,
      reason: wait?.text ?? j.reason,
      projectId: j.projectId,
      interactive: j.interactive,
      runNext: j.runNext,
      authority: j.authority,
      source: { kind: j.sourceKind, url: j.sourceUrl, label: j.sourceLabel },
      requestedBy: j.requestedBy
        ? { id: j.requestedBy, name: row.requesterName ?? "Former member" }
        : j.requester && { ...j.requester, id: `lictory:${j.requester.id}` },
      agent: {
        id: row.agent.id,
        name: row.agent.name,
        codingTool: row.agent.codingTool,
        model: row.agent.model,
      },
      machine: row.node?.id ? row.node : null,
      generation: j.generation,
      openRequests: row.openRequests,
      change: {
        state: c.state,
        branch: j.branch,
        headSha: c.headSha,
        number: c.number,
        url: c.url,
        readiness: reviewState({ p, j, c }, gate, wait, row.openRequests),
        checks: gate.checks,
        review: gate.review,
        blockers: c.state === "open" ? gate.blockers : [],
        warnings: gate.warnings,
        decisions: gate.decisions,
        mergeBy: gate.mergeBy,
        missingChecks: gate.missingChecks,
        automaticBlockers: gate.automaticBlockers,
        publishedHeadSha: gate.publishedHeadSha,
        reviewJobId: gate.reviewJobId,
        ...(limit === 1 && { evidence: gate.evidence }),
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
export type JobFilter = {
  projectId?: string;
  reportSince?: string;
  states?: JobState[];
  changes?: ChangeState[];
  before?: string;
  limit?: number;
  search?: string;
  mine?: boolean;
};
const jobPattern = /^([a-z0-9]+)-(\d{1,9})$/i;
function byName(org: string, name: RegExpMatchArray) {
  return and(
    sql`${job.projectId} in (select id from project where organization_id=${org} and key=${name[1]!.toUpperCase()})`,
    eq(job.number, Number(name[2])),
  );
}
export async function listJobs(
  hub: Hub,
  principal: Principal,
  filter: JobFilter = {},
): Promise<{ jobs: JobView[]; next: string | null }> {
  const limit = Math.min(filter.limit ?? 50, 100);
  const term = filter.search?.trim();
  const org = principal.organizationId;
  const name = term?.match(jobPattern);
  const number = term?.match(/^#?(\d{1,9})$/);
  const exact = name ? byName(org, name) : undefined;
  const words = term
    ?.match(/[\p{L}\p{N}]+/gu)
    ?.map((w) => w + ":*")
    .join(" & ");
  const match = sql`to_tsquery('simple',${words ?? ""})`;
  // Evaluate the inverted indexes once, even when the planner prefers a sorted job scan.
  const search = term
    ? sql`${job.id} = any(array(
    select id from job where organization_id=${org} and search_words(title || ' ' || task || ' ' || branch) @@ ${match}
    union all select job_id from change where organization_id=${org} and search_words(files::text) @@ ${match}
    union all select job_id from job_change where organization_id=${org} and changed_paths(files) @@ ${match}
    ${number ? sql`union all select job_id from change where organization_id=${org} and number=${Number(number[1])}` : sql``}
    ${name ? sql`union all select j.id from job j join project p on p.id=j.project_id where p.organization_id=${org} and j.organization_id=${org} and p.key=${name[1]!.toUpperCase()} and j.number=${Number(name[2])}` : sql``}
  ))`
    : undefined;
  // A report spans all producers, including a change updated long after the job finished.
  const since = filter.reportSince;
  const report = since
    ? sql`(
    (${job.state} in ('failed','waiting','held','queued') and ${job.stateSince} >= ${since}::timestamptz)
    or exists (select 1 from job_request r where r.organization_id=${org} and r.job_id=${job.id}
      and r.state='open' and r.created_at >= ${since}::timestamptz)
    or exists (select 1 from change c where c.organization_id=${org} and c.job_id=${job.id}
      and (c.state in ('pushed','open','merging') or c.problem is not null)
      and greatest(c.updated_at,${job.stateSince}) >= ${since}::timestamptz)
    or exists (select 1 from attempt a where a.organization_id=${org} and a.job_id=${job.id}
      and a.generation=${job.generation} and a.publication='kept' and a.ended_at>=${since}::timestamptz)
  )`
    : undefined;
  // Include rank in the keyset. A pinned, older exact name must not hide newer matches on page two.
  const rank = exact ?? sql`false`;
  const before = filter.before
    ? sql`(${rank},${job.createdAt},${job.id}) < (select ${rank},${job.createdAt},${job.id} from job join project on project.id=job.project_id where job.id=${filter.before} and job.organization_id=${org} and ${readableProjects(principal)})`
    : undefined;
  const rows = await load(
    hub,
    principal,
    and(
      filter.projectId ? eq(job.projectId, filter.projectId) : undefined,
      filter.states?.length ? inArray(job.state, filter.states) : undefined,
      filter.changes?.length
        ? inArray(
            job.id,
            hub.db
              .select({ id: change.jobId })
              .from(change)
              .where(and(eq(change.organizationId, org), inArray(change.state, filter.changes))),
          )
        : undefined,
      filter.mine
        ? principal.kind === "person"
          ? eq(job.requestedBy, principal.userId)
          : eq(job.requestedByToken, principal.token.id)
        : undefined,
      search,
      report,
      before,
    ),
    limit + 1,
    exact,
  );
  return {
    jobs: rows.slice(0, limit).map((r) => r.view),
    next: rows.length > limit ? rows[limit - 1]!.view.id : null,
  };
}
export const runningStates = jobStates.filter((s) => jobMachine.allows(s, "cancel"));

// One query for the visible page. Only the job itself also needs command output.
export async function addLocalEvidence(
  hub: Hub,
  principal: Principal,
  jobs: Awaited<ReturnType<typeof load>>,
  detail = false,
) {
  const ended = jobs.filter(({ row }) => row.attemptEndedAt && !row.job.detailsRemovedAt);
  if (!ended.length) return;
  const rows = await hub.db
    .select({
      jobId: jobEvent.jobId,
      seq: jobEvent.seq,
      generation: jobEvent.generation,
      type: jobEvent.type,
      at: jobEvent.at,
      data: sql<Record<string, unknown>>`case
          when ${jobEvent.type} = 'file_change' then '{}'::jsonb
          when ${jobEvent.type} = 'command' then (${jobEvent.data} - 'output') ||
            jsonb_build_object('output',right(${jobEvent.data}->>'output',1500))
          else ${jobEvent.data} end`,
    })
    .from(jobEvent)
    .where(
      and(
        eq(jobEvent.organizationId, principal.organizationId),
        or(
          ...ended.map(({ view }) =>
            and(eq(jobEvent.jobId, view.id), eq(jobEvent.generation, view.generation)),
          ),
        ),
        sql`(${jobEvent.type} in ('command','file_change','plan','request_answered')
            or (${jobEvent.type}='tool' and ${jobEvent.data} ? 'by'))`,
      ),
    )
    .orderBy(asc(jobEvent.seq));

  const events = Map.groupBy(rows, (e) => e.jobId);
  for (const { row, view } of ended) {
    const local = localEvidence(
      (events.get(view.id) ?? []).map((e) => ({ ...e, at: e.at.toISOString() })),
      { generation: view.generation, headSha: row.attemptHead, endedAt: row.attemptEndedAt },
      view.agent?.codingTool,
    );
    if (detail) view.change.local = local;
    if (view.change.state === "open")
      view.change.warnings = [
        ...(view.change.warnings ?? []),
        ...localWarnings(local, view.change.headSha),
      ];
  }
}

export async function readJob(hub: Hub, principal: Principal, id: string): Promise<JobDetail> {
  const name = id.match(jobPattern);
  const [found] = await load(
    hub,
    principal,
    name ? byName(principal.organizationId, name) : eq(job.id, id),
    1,
  );
  if (!found) throw notFound("job");
  id = found.view.id;
  const attempts = await hub.db
    .select({ attempt, node: node.name })
    .from(attempt)
    .innerJoin(node, own(node, attempt.organizationId, attempt.nodeId))
    .where(and(eq(attempt.organizationId, principal.organizationId), eq(attempt.jobId, id)))
    .orderBy(asc(attempt.generation));
  const { job: j, project: p } = found.row;
  const [added] =
    principal.kind === "person"
      ? await hub.db
          .select({ role: projectMember.role })
          .from(projectMember)
          .where(and(eq(projectMember.projectId, p.id), eq(projectMember.userId, principal.userId)))
      : [];
  // Lictory is the one place to steer its jobs.
  const may =
    j.authority === "shift"
      ? projectCapabilitiesOf(principal, p.id, {
          visibility: p.visibility,
          memberRole: added?.role ?? null,
        })
      : [];
  const publishable =
    jobMachine.allows(j.state, "publish") &&
    (await mayPublish(hub.db, principal.organizationId, id));
  const steps: JobDetail["steps"] = [];
  const actions: JobDetail["actions"] = [];
  if (may.includes("steerJob")) {
    for (const choice of jobMachine.available(j.state)) {
      if (choice === "publish" && !publishable) continue;
      if (p.archivedAt && ["retry", "resume", "followUp"].includes(choice)) continue;
      if (choice === "followUp" && ["merged", "merging"].includes(found.row.change.state)) continue;
      if (choice === "message" && found.view.openRequests && !may.includes("answerRequest"))
        continue;
      if (
        choice === "message" ||
        choice === "followUp" ||
        choice === "runNext" ||
        choice === "keepOpen"
      )
        actions.push(choice);
      else {
        const step = jobStep.options.find((s) => s === choice);
        if (step) steps.push(step);
      }
    }
    if (jobMachine.allows(j.state, "finish")) {
      if (j.interactive || (j.state === "waiting" && !found.view.openRequests))
        steps.push("finish");
      if (
        may.includes("openWorkspace") &&
        hub.config.SHIFT_WORKSPACE_DOMAIN &&
        j.sourceKind !== "review" &&
        principal.kind === "person" &&
        !principal.token
      )
        actions.push("openWorkspace");
    }
  }
  // An approval is stored under who gave it. People read a name.
  const { evidence } = found.view.change;
  await addLocalEvidence(hub, principal, [found], true);
  const approvers = evidence?.flatMap((e) => (e.kind === "approval" && e.userId) || []) ?? [];
  const names = new Map(
    approvers.length
      ? (
          await hub.db
            .select({ id: user.id, name: user.name })
            .from(user)
            .where(inArray(user.id, approvers))
        ).map((u) => [u.id, u.name])
      : [],
  );
  return {
    ...found.view,
    change: {
      ...found.view.change,
      evidence: evidence?.map((e) =>
        e.kind === "approval" ? { ...e, name: names.get(e.userId ?? "") ?? "Former member" } : e,
      ),
    },
    task: j.task,
    detailsRemovedAt: iso(j.detailsRemovedAt),
    baseBranch: j.baseBranch,
    summary: j.summary,
    error: j.error,
    attempts: attempts.map(({ attempt: a, node: name }) => ({
      id: a.id,
      generation: a.generation,
      state: a.state,
      reason: a.reason,
      machine: name,
      startedAt: iso(a.startedAt),
      endedAt: iso(a.endedAt),
      cause: a.cause,
      error: a.error,
      publication: a.publication,
      startSha: a.startSha,
      headSha: a.headSha,
    })),
    steps,
    actions,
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
    .innerJoin(project, own(project, job.organizationId, job.projectId))
    .where(and(eq(job.id, id), readableProjects(principal)));
  if (!visible) throw notFound("job");
  const limit = Math.min(range.limit ?? 200, 500);
  const newest = range.after === undefined;
  const rows = await hub.db
    .select({ event: jobEvent, requestId: jobRequest.id })
    .from(jobEvent)
    .leftJoin(
      jobRequest,
      and(
        inArray(jobEvent.type, ["request", "request_withdrawn"]),
        eq(jobRequest.organizationId, jobEvent.organizationId),
        eq(jobRequest.jobId, jobEvent.jobId),
        eq(jobRequest.generation, jobEvent.generation),
        eq(jobRequest.externalId, sql`${jobEvent.data}->>'requestId'`),
      ),
    )
    .where(
      and(
        eq(jobEvent.organizationId, principal.organizationId),
        eq(jobEvent.jobId, id),
        range.after === undefined ? undefined : gt(jobEvent.seq, range.after),
        range.before === undefined ? undefined : lt(jobEvent.seq, range.before),
      ),
    )
    .orderBy(newest ? desc(jobEvent.seq) : asc(jobEvent.seq))
    .limit(limit);
  return (newest ? rows.toReversed() : rows).map(({ event: e, requestId }) => ({
    seq: e.seq,
    generation: e.generation,
    type: e.type,
    at: e.at.toISOString(),
    data:
      e.type === "request" || e.type === "request_withdrawn" ? { ...e.data, requestId } : e.data,
  }));
}

export async function listRequests(
  hub: Hub,
  principal: Principal,
  filter: { jobId?: string; open?: boolean; ids?: string[] } = {},
): Promise<RequestView[]> {
  const rows = await hub.db
    .select({ request: jobRequest, job, key: project.key, answeredBy: user.name })
    .from(jobRequest)
    .innerJoin(job, own(job, jobRequest.organizationId, jobRequest.jobId))
    .innerJoin(project, own(project, job.organizationId, job.projectId))
    .leftJoin(user, eq(user.id, jobRequest.answeredBy))
    .where(
      and(
        eq(jobRequest.organizationId, principal.organizationId),
        readableProjects(principal),
        filter.jobId ? eq(jobRequest.jobId, filter.jobId) : undefined,
        filter.open ? eq(jobRequest.state, "open") : undefined,
        filter.ids ? inArray(jobRequest.id, filter.ids) : undefined,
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
    kind: r.kind,
    title: r.title,
    detail: r.detail,
    action: r.action ?? null,
    options: r.options,
    state: r.state,
    answer: r.answer,
    answeredBy: r.answeredBy
      ? { id: r.answeredBy, name: answeredBy ?? "Former member" }
      : r.answeredName
        ? { id: "lictory", name: r.answeredName }
        : null,
    createdAt: iso(r.createdAt)!,
  }));
}
