import {
  ONLINE_SECONDS,
  changeMachine,
  jobMachine,
  nodeReaches,
  type Attention,
  type AttentionItem,
  type Summary,
} from "@lictory/shift-contracts";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  change,
  connection,
  modelConnection,
  node,
  job,
  jobRequest,
  project,
  projectMember,
  usageRecord,
  usageTotal,
} from "../db/schema.ts";
import {
  actor,
  can,
  projectCapabilitiesOf,
  readableProjects,
  refresh,
  requireProject,
  type Principal,
} from "./access.ts";
import { openBreakers } from "./breaker.ts";
import { notFound, own, write, type Hub } from "./core.ts";
import { jobName, lockJob } from "./jobs.ts";
import { branchTroubles } from "./repairs.ts";
import { hubTrouble, hubWasAway } from "./recovery.ts";
import { listRequests, load } from "./views.ts";

type Filter = { projectId?: string; mine?: boolean };
const scope = (p: Principal, f: Filter) =>
  and(
    eq(job.organizationId, p.organizationId),
    readableProjects(p),
    f.projectId ? eq(job.projectId, f.projectId) : undefined,
    f.mine
      ? p.kind === "person"
        ? eq(job.requestedBy, p.userId)
        : eq(job.requestedByToken, p.token.id)
      : undefined,
  );

export async function attention(
  hub: Hub,
  p: Principal,
  f: Filter & { cursor?: string; limit?: number; notifications?: boolean | "channel" } = {},
): Promise<Attention> {
  const org = p.organizationId;
  const user = p.kind === "person" ? p.userId : "";
  const rights = await hub.db
    .select({
      id: project.id,
      name: project.name,
      connectionId: project.connectionId,
      visibility: project.visibility,
      memberRole: projectMember.role,
    })
    .from(project)
    .leftJoin(
      projectMember,
      and(eq(projectMember.projectId, project.id), eq(projectMember.userId, user)),
    )
    .where(and(readableProjects(p), f.projectId ? eq(project.id, f.projectId) : undefined));
  const permissions = new Map(rights.map((r) => [r.id, projectCapabilitiesOf(p, r.id, r)]));
  const counts: Attention["counts"] = {
    question: 0,
    permission: 0,
    message: 0,
    failed: 0,
    change_ready: 0,
    change_blocked: 0,
  };
  const groups = new Map<string, number>();
  const items: AttentionItem[] = [];
  const actionable = rights
    .filter(
      (r) =>
        p.kind === "service" ||
        permissions
          .get(r.id)!
          .some((c) => ["answerRequest", "steerJob", "mergeChange"].includes(c)),
    )
    .map((r) => r.id);
  const review = actionable.filter((id) => permissions.get(id)!.includes("mergeChange"));
  // A contributor can send work back for red checks or objections. Approval
  // alone needs a reviewer. Recheck all evidence against the exact head below.
  const relevant = review.length ? sql`c.project_id in ${review} or` : sql``;
  // Restrict before computing gates. Never page the organization and then discard other projects.
  const mineColumn =
    p.kind === "service" ? sql`requested_by_token=${p.token.id}` : sql`requested_by=${user}`;
  const candidates = actionable.length
    ? await hub.db
        .select({ id: job.id })
        .from(job)
        .innerJoin(project, own(project, job.organizationId, job.projectId))
        .where(
          and(
            scope(p, f),
            inArray(job.projectId, actionable),
            sql`${job.id} in (
 select job_id from job_request where organization_id=${org} and state='open'
 union all select id from job where organization_id=${org} and state='waiting'
 union all select id from job where organization_id=${org} and state='failed' and ${mineColumn} and dismissed_generation is distinct from generation
 union all select j.id from job j join change c on c.organization_id=j.organization_id and c.job_id=j.id
   join project p on p.organization_id=j.organization_id and p.id=j.project_id
   where j.organization_id=${org} and j.state='completed' and j.${mineColumn} and c.state='pushed'
   and p.connection_id is null and j.dismissed_generation is distinct from j.generation
 union all select c.job_id from change c where c.organization_id=${org} and c.state='open' and
   (${relevant} c.merge_issue is not null or exists(select 1 from evidence e
    where e.organization_id=c.organization_id and e.job_id=c.job_id and e.head_sha=c.head_sha
    and (e.conclusion='failure' or (e.conclusion='pending' and e.kind='review'))))
 union all select job_id from change where organization_id=${org} and problem is not null
 union all select job_id from attempt where organization_id=${org} and publication='kept'
 )`,
          ),
        )
    : [];
  for (let offset = 0; offset < candidates.length; offset += 500) {
    const ids = candidates.slice(offset, offset + 500).map((r) => r.id);
    const keys = sql`(select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`;
    const [rows, requests] = await Promise.all([
      load(hub, p, sql`${job.id} in ${keys}`, ids.length + 1),
      hub.db
        .selectDistinctOn([jobRequest.jobId], {
          id: jobRequest.id,
          jobId: jobRequest.jobId,
          kind: jobRequest.kind,
          at: jobRequest.createdAt,
          title: jobRequest.title,
        })
        .from(jobRequest)
        .where(
          and(
            eq(jobRequest.organizationId, org),
            sql`${jobRequest.jobId} in ${keys}`,
            eq(jobRequest.state, "open"),
          ),
        )
        .orderBy(jobRequest.jobId, jobRequest.createdAt, jobRequest.id),
    ]);
    const byJob = new Map(requests.map((r) => [r.jobId, r]));
    for (const { row, view } of rows) {
      const { job: j, change: c, connection } = row;
      const may = permissions.get(j.projectId)!;
      const mine = p.kind === "person" ? j.requestedBy === user : j.requestedByToken === p.token.id;
      const own =
        connection?.credentialKind !== "person" || (!p.token && user === connection.ownerUserId);
      const steer = own && may.includes("steerJob");
      // Lictory asks its people itself.
      if (j.authority !== "shift") continue;
      const req = byJob.get(j.id);
      const add = (
        kind: AttentionItem["kind"],
        action: AttentionItem["action"],
        at: Date,
        reason: string | null,
        cause: string | null = null,
        requestId?: string,
      ) => {
        counts[kind]++;
        if (cause) groups.set(cause, (groups.get(cause) ?? 0) + 1);
        items.push({
          kind,
          job: view,
          action,
          mine,
          since: at.toISOString(),
          reason,
          cause,
          ...(requestId && { requestId }),
        });
      };
      if (req) {
        if (own && may.includes("answerRequest"))
          add(req.kind, "answer", req.at, req.title, null, req.id);
        else if (p.kind === "service")
          add(req.kind, "needs_person", req.at, req.title, null, req.id);
        continue;
      }
      if (j.state === "waiting" && steer && jobMachine.allows(j.state, "message")) {
        add("message", "message", j.stateSince, view.wait?.text ?? null);
        continue;
      }
      if (jobMachine.allows(j.state, "cancel") || row.project.archivedAt) continue;
      if (
        j.state === "failed" &&
        mine &&
        steer &&
        j.dismissedGeneration !== j.generation &&
        jobMachine.allows(j.state, "retry")
      ) {
        add("failed", "retry", j.endedAt ?? j.stateSince, j.error, j.cause ?? "agent");
        continue;
      }
      const kept = row.publication === "kept";
      const problem = c.problem ?? (kept ? "The code host did not take this change." : null);
      if (kept && may.includes("steerJob") && jobMachine.allows(j.state, "publish")) {
        add("change_blocked", "publish", c.updatedAt, problem, "host");
        continue;
      }
      const again = row.publication === "unchanged" && j.generation > 1 ? "No new commit" : null;
      // No code host can merge it, so its requester takes it from here.
      if (toTake(j, c, row.project)) {
        if (mine && steer && !problem && j.dismissedGeneration !== j.generation)
          add("change_ready", "take", c.updatedAt, again);
        continue;
      }
      const gate = view.change;
      // A shared channel has no vote. Report the gate without choosing a reviewer.
      const channelReview =
        f.notifications === "channel" &&
        c.observedAt &&
        changeMachine.allows(c.state, "requestMerge");
      if (
        !problem &&
        (gate.decisions?.includes("merge") || (channelReview && !gate.blockers.length))
      ) {
        add("change_ready", "review", c.updatedAt, again);
        continue;
      }
      const red = gate.checks === "failed" || gate.review === "changes_requested" || c.mergeIssue;
      if (!problem && (c.state !== "open" || (!red && gate.checks === "pending"))) continue;
      if (!red && !problem && (gate.decisions?.includes("approve") || channelReview)) {
        add("change_blocked", "review", c.updatedAt, gate.blockers.join(" "));
        continue;
      }
      if (
        (problem || red) &&
        steer &&
        changeMachine.allows(c.state, "push") &&
        jobMachine.allows(j.state, "followUp")
      )
        add(
          "change_blocked",
          "send_back",
          c.updatedAt,
          problem ?? gate.blockers.join(" "),
          problem ? "host" : red ? "checks" : null,
        );
    }
  }
  // Failures and questions stay ahead of the finished work, even across pages.
  const rank = {
    question: 0,
    permission: 0,
    message: 0,
    change_ready: 1,
    change_blocked: 2,
    failed: 0,
  };
  items.sort(
    (a, b) =>
      rank[a.kind] - rank[b.kind] ||
      Number(b.mine) - Number(a.mine) ||
      a.since.localeCompare(b.since) ||
      a.job.id.localeCompare(b.job.id),
  );
  const start = f.cursor ? items.findIndex((i) => i.job.id === f.cursor) + 1 : 0;
  const page = f.notifications ? items : items.slice(start, start + Math.min(f.limit ?? 50, 100));
  const requestIds = page.flatMap((i) => (i.requestId ? [i.requestId] : []));
  if (!f.notifications && requestIds.length) {
    const requests = await listRequests(hub, p, { ids: requestIds, open: true });
    for (const item of page)
      if (item.requestId) item.request = requests.find((r) => r.id === item.requestId);
  }
  return {
    ...(!f.cursor &&
      !f.notifications &&
      p.kind === "person" &&
      !p.token && { outages: await outages(hub, p, rights) }),
    items: page,
    total: items.length,
    counts,
    causes: [...groups].filter(([, n]) => n > 1).map(([cause, count]) => ({ cause, count })),
    next: start + page.length < items.length ? page.at(-1)!.job.id : null,
  };
}

const UNTRIED_MS = 10 * 60_000;
/** The same problems as Settings and Machines, including services with no job in the list. */
async function outages(
  hub: Hub,
  p: Extract<Principal, { kind: "person" }>,
  projects: { id: string; name: string; connectionId: string | null }[],
) {
  const org = p.organizationId;
  const shared = can(p, "manageConnections");
  const lines: NonNullable<Attention["outages"]> = [];
  if (can(p, "manageOrganization"))
    for (const line of await hubTrouble(hub)) lines.push({ kind: "hub", ...line });
  const down = await openBreakers(hub.db, org);
  for (const kind of ["model", "host"] as const) {
    if (kind === "host" && !shared) continue;
    const table = kind === "model" ? modelConnection : connection;
    const rows = await hub.db
      .select({ id: table.id, name: table.name, problem: table.problem })
      .from(table)
      .where(
        and(
          eq(table.organizationId, org),
          kind === "model"
            ? and(
                eq(modelConnection.enabled, true),
                sql`${modelConnection.removedAt} is null`,
                shared ? undefined : eq(modelConnection.ownerUserId, p.userId),
              )
            : sql`${connection.kind} <> 'lictory' and ${connection.secretId} is not null`,
        ),
      );
    for (const row of rows) {
      const wait =
        kind === "model" ? down(row.id, null) : down(null, { id: row.id, connectionId: row.id });
      const text = row.problem ?? wait?.text;
      if (text)
        lines.push({
          kind,
          id: row.id,
          name: row.name,
          text,
          ...(wait?.until && { until: wait.until }),
        });
    }
  }
  for (const row of projects) {
    if (row.connectionId) continue;
    const wait = down(null, { id: row.id, connectionId: null });
    // Only a job can try it again. Long untried, none needs it, and nobody knows whether it is down.
    if (wait && Date.parse(wait.until!) > Date.now() - UNTRIED_MS)
      lines.push({
        kind: "repository",
        id: row.id,
        name: row.name,
        text: wait.text,
        ...(wait.until && { until: wait.until }),
      });
  }
  const seen = new Set<string>();
  if (projects.length)
    for (const { project: row, text } of await branchTroubles(
      hub.db,
      and(
        eq(project.organizationId, org),
        inArray(
          project.id,
          projects.map((r) => r.id),
        ),
      ),
    )) {
      if (!seen.has(row.id)) lines.push({ kind: "branch", id: row.id, name: row.name, text });
      seen.add(row.id);
    }
  if (can(p, "readFleet")) {
    const offline = sql<boolean>`${node.lastSeenAt} <= now() - make_interval(secs => ${ONLINE_SECONDS})`;
    const machines = await hub.db
      .select({
        id: node.id,
        name: node.name,
        poolId: node.poolId,
        reach: node.reach,
        machine: node.machine,
        refusing: node.refusing,
        running: sql<number>`(select count(*)::int from attempt a where a.organization_id=${org} and a.machine_id="machine"."id" and a.state in ('assigned','running','waiting'))`,
        offline,
      })
      .from(node)
      .where(and(eq(node.organizationId, org), eq(node.state, "active")));
    type Machine = (typeof machines)[number];
    const tools = (m: Machine) => m.machine.harnesses.map((h) => h.id);
    /** Whether every job of one machine may run on the other. */
    const covers = (other: Machine, m: Machine) =>
      !other.offline &&
      !other.refusing &&
      !other.machine.updating &&
      other.running < other.machine.slots &&
      other.poolId === m.poolId &&
      nodeReaches.indexOf(other.reach) >= nodeReaches.indexOf(m.reach) &&
      tools(m).every((t) => tools(other).includes(t));
    // Right after a restart no machine had the time to say that it is here.
    const early = machines.some((m) => m.offline) && (await hubWasAway(hub));
    for (const m of machines)
      if (m.offline ? !early : m.refusing && !m.machine.updating)
        lines.push({
          kind: "machine",
          id: m.id,
          name: m.name,
          text: !m.offline
            ? "Refusing new jobs."
            : machines.some((other) => covers(other, m))
              ? "Offline. Another machine can take its jobs."
              : "Offline.",
        });
  }
  return lines;
}

const toTake = (
  j: Pick<typeof job.$inferSelect, "state">,
  c: Pick<typeof change.$inferSelect, "state">,
  p: Pick<typeof project.$inferSelect, "connectionId">,
) => j.state === "completed" && c.state === "pushed" && !p.connectionId;

/** Clears a failure, or a change nobody but its requester can take, off the requester's list. */
export async function dismissJob(
  hub: Hub,
  p: Principal,
  id: string,
  generation: number,
  dismiss: boolean,
) {
  await write(hub, p.organizationId, async (w) => {
    const now = await refresh(w.tx, p);
    const j = await lockJob(w.tx, w.organizationId, id);
    const target = await requireProject(w.tx, now, j.projectId, "steerJob");
    const [c] = await w.tx
      .select({ state: change.state })
      .from(change)
      .where(and(eq(change.organizationId, w.organizationId), eq(change.jobId, id)));
    if (
      now.kind !== "person" ||
      j.requestedBy !== now.userId ||
      j.generation !== generation ||
      !(j.state === "failed" || (c && toTake(j, c, target)))
    )
      throw notFound("job");
    await w.tx
      .update(job)
      .set({ dismissedGeneration: dismiss ? generation : null })
      .where(and(eq(job.organizationId, w.organizationId), eq(job.id, id)));
    await w.audit(
      actor(now),
      dismiss ? "job.dismiss" : "job.undismiss",
      { kind: "job", id, name: jobName(target.key, j.number) },
      { generation },
    );
    await w.notify("job", id, j.projectId, [j.state]);
  });
}

export async function summary(
  hub: Hub,
  p: Principal,
  f: Filter & { since: string },
): Promise<Summary> {
  const since = new Date(f.since);
  const result: Summary = {
    since: since.toISOString(),
    finished: 0,
    merged: 0,
    waiting: 0,
    failed: {},
    costMicroUsd: 0,
    unpriced: 0,
  };
  const rows = await hub.db
    .select({ state: job.state, cause: job.cause, n: sql<number>`count(*)::int` })
    .from(job)
    .innerJoin(project, own(project, job.organizationId, job.projectId))
    .where(
      and(
        scope(p, f),
        sql`${job.state} in ('completed','failed','waiting','held','queued') and ${job.stateSince} >= ${f.since}::timestamptz`,
      ),
    )
    .groupBy(job.state, job.cause);
  for (const { state, cause, n } of rows) {
    if (state === "completed") result.finished += n;
    else if (state === "failed")
      result.failed[cause ?? "agent"] = (result.failed[cause ?? "agent"] ?? 0) + n;
    else result.waiting += n;
  }
  const [merges] = await hub.db
    .select({ n: sql<number>`count(*)::int` })
    .from(change)
    .innerJoin(job, own(job, change.organizationId, change.jobId))
    .innerJoin(project, own(project, job.organizationId, job.projectId))
    .where(
      and(
        scope(p, f),
        eq(change.organizationId, p.organizationId),
        sql`${change.mergedAt} >= ${f.since}::timestamptz`,
      ),
    );
  result.merged = merges!.n;
  // Only the first partial UTC day needs individual calls. A service token
  // has no person dimension, so its own jobs must be matched by token.
  const byToken = f.mine && p.kind === "service";
  const midnight = new Date(since);
  if (midnight.setUTCHours(0, 0, 0, 0) < since.getTime())
    midnight.setUTCDate(midnight.getUTCDate() + 1);
  let calls = 0,
    cost = 0;
  if (!byToken) {
    const [days] = await hub.db
      .select({
        cost: sql`sum(${usageTotal.costMicroUsd})`,
        unknown: sql`sum(${usageTotal.unpriced})`,
        calls: sql`sum(${usageTotal.calls})`,
      })
      .from(usageTotal)
      .innerJoin(project, own(project, usageTotal.organizationId, usageTotal.projectId))
      .where(
        and(
          eq(usageTotal.organizationId, p.organizationId),
          readableProjects(p),
          f.projectId ? eq(usageTotal.projectId, f.projectId) : undefined,
          f.mine && p.kind === "person" ? eq(usageTotal.requestedBy, p.userId) : undefined,
          sql`${usageTotal.day}>=${midnight.toISOString().slice(0, 10)}::date`,
        ),
      );
    result.unpriced = Number(days!.unknown);
    calls = Number(days!.calls);
    cost = Number(days!.cost);
  }
  if (byToken || since < midnight) {
    const [usage] = await hub.db
      .select({
        cost: sql`sum(${usageRecord.costMicroUsd})`,
        unknown: sql<number>`count(*) filter(where ${usageRecord.costMicroUsd} is null)::int`,
        calls: sql<number>`count(*)::int`,
      })
      .from(usageRecord)
      .innerJoin(job, own(job, usageRecord.organizationId, usageRecord.jobId))
      .innerJoin(project, own(project, job.organizationId, job.projectId))
      .where(
        and(
          scope(p, f),
          eq(usageRecord.organizationId, p.organizationId),
          sql`${usageRecord.at}>=${f.since}::timestamptz`,
          byToken ? undefined : sql`${usageRecord.at}<${midnight.toISOString()}::timestamptz`,
        ),
      );
    result.unpriced += usage!.unknown;
    calls += usage!.calls;
    cost += Number(usage!.cost);
  }
  result.costMicroUsd = calls && result.unpriced === calls ? null : cost;
  return result;
}
