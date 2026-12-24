import type { Band, Bar, BarOutcome, Doing } from "@lictory/shift-contracts/band";
import type { JobEventType } from "@lictory/shift-contracts/events";
import { passes } from "@lictory/shift-contracts/causes";
import { and, desc, eq, gte, inArray, isNull, or, sql } from "drizzle-orm";
import { attempt, change, job, jobRequest, machineOutage, node, project } from "../db/schema.ts";
import { can, readableProjects, type Principal } from "./access.ts";
import { own, type Hub } from "./core.ts";
import { jobName } from "./jobs.ts";

type Filter = { projectId?: string; mine?: boolean; machineId?: string };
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
const MOST = 1500;

export async function readBand(
  hub: Hub,
  p: Principal,
  { hours, ...f }: Filter & { hours: number },
): Promise<Band> {
  const to = new Date();
  const from = new Date(to.getTime() - hours * 3600_000);
  const rows = await hub.db
    .select({
      id: attempt.id,
      jobId: job.id,
      generation: attempt.generation,
      number: job.number,
      key: project.key,
      title: job.title,
      machineId: node.id,
      machine: node.name,
      state: attempt.state,
      jobState: job.state,
      latest: sql<boolean>`${attempt.generation} = ${job.generation}`,
      cause: attempt.cause,
      stoppedAt: attempt.clockStoppedAt,
      from: sql<Date>`coalesce(${attempt.startedAt}, ${attempt.createdAt})`.mapWith(
        attempt.createdAt,
      ),
      to: attempt.endedAt,
      merged: sql<boolean>`${change.state} = 'merged'`,
    })
    .from(attempt)
    .innerJoin(job, own(job, attempt.organizationId, attempt.jobId))
    .innerJoin(project, own(project, job.organizationId, job.projectId))
    .innerJoin(node, own(node, attempt.organizationId, attempt.nodeId))
    .leftJoin(change, and(eq(change.jobId, job.id), eq(change.organizationId, job.organizationId)))
    .where(
      and(
        eq(attempt.organizationId, p.organizationId),
        scope(p, f),
        f.machineId ? eq(attempt.nodeId, f.machineId) : undefined,
        or(
          gte(attempt.endedAt, from),
          isNull(attempt.endedAt),
          // Parked: its place is free, and its question is still open.
          sql`exists (select 1 from job_request r where r.organization_id = ${p.organizationId}
            and r.job_id = ${attempt.jobId} and r.generation = ${attempt.generation} and r.state = 'open')`,
        ),
      ),
    )
    .orderBy(desc(attempt.createdAt), desc(attempt.id))
    .limit(MOST + 1);
  const more = rows.length > MOST;
  if (more) rows.pop();
  const asked = rows.length
    ? await hub.db
        .select({
          jobId: jobRequest.jobId,
          generation: jobRequest.generation,
          from: jobRequest.createdAt,
          to: jobRequest.answeredAt,
          state: jobRequest.state,
        })
        .from(jobRequest)
        .where(
          and(
            eq(jobRequest.organizationId, p.organizationId),
            sql`${jobRequest.jobId} in (select jsonb_array_elements_text(${JSON.stringify([...new Set(rows.map((r) => r.jobId))])}::jsonb))`,
            or(eq(jobRequest.state, "open"), gte(jobRequest.answeredAt, from)),
          ),
        )
    : [];
  // Who may not read the machines sees only what the runs say of them.
  const silent = can(p, "readFleet")
    ? await hub.db
        .select({ machineId: machineOutage.nodeId, from: machineOutage.from, to: machineOutage.to })
        .from(machineOutage)
        .where(
          and(
            eq(machineOutage.organizationId, p.organizationId),
            f.machineId ? eq(machineOutage.nodeId, f.machineId) : undefined,
            or(isNull(machineOutage.to), gte(machineOutage.to, from)),
          ),
        )
        .orderBy(machineOutage.from)
        .limit(MOST)
    : [];
  const of = (id: string, generation: number) => `${id} ${generation}`;
  const waits = Map.groupBy(asked, (r) => of(r.jobId, r.generation));
  const outcome = (r: (typeof rows)[number]): BarOutcome => {
    if (!r.to) return "running";
    if (r.state === "lost") return "lost";
    if (r.latest && r.jobState === "failed") return "failed";
    if (r.state === "failed") return r.cause && passes(r.cause) ? "stopped" : "failed";
    if (r.state !== "completed") return "stopped";
    return r.merged ? "merged" : "done";
  };
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    machines: [...new Map(rows.map((r) => [r.machineId, r.machine]))].map(([id, name]) => ({
      id,
      name,
    })),
    bars: rows.map((r): Bar => {
      const here = (waits.get(of(r.jobId, r.generation)) ?? []).flatMap((w) => {
        // What nobody answered ended with its attempt.
        const until = w.state === "open" ? null : (w.to ?? r.to);
        return w.state === "open" || until
          ? [{ from: w.from.toISOString(), to: until && until.toISOString() }]
          : [];
      });
      if (!here.length && r.state === "waiting" && r.stoppedAt)
        here.push({ from: r.stoppedAt.toISOString(), to: null });
      return {
        id: r.id,
        jobId: r.jobId,
        name: jobName(r.key, r.number),
        title: r.title,
        machineId: r.machineId,
        from: r.from.toISOString(),
        to: r.to && r.to.toISOString(),
        outcome: outcome(r),
        cause: r.cause,
        waits: here,
      };
    }),
    outages: silent.map((o) => ({
      machineId: o.machineId,
      from: o.from.toISOString(),
      to: o.to && o.to.toISOString(),
    })),
    more,
  };
}

const first = (text: unknown) =>
  typeof text === "string" ? (text.trim().split("\n")[0] ?? "").slice(0, 200) : "";
const phases: Record<string, string> = {
  preparing: "Preparing",
  setup: "Setting up",
  working: "Started",
  saving: "Saving the work",
  publishing: "Publishing",
  idle: "Waiting",
};
function doing(type: JobEventType, data: Record<string, unknown>): [string, string | null] {
  switch (type) {
    case "command":
      return [data.status === "running" ? "Running" : "Ran", first(data.command)];
    case "file_change": {
      const files = Array.isArray(data.files) ? (data.files as { path?: unknown }[]) : [];
      return ["Edited", files.length > 1 ? `${files.length} files` : first(files[0]?.path) || null];
    }
    case "tool": {
      const input = (data.input ?? {}) as Record<string, unknown>;
      return [first(data.name), first(input.file_path ?? input.path ?? input.pattern) || null];
    }
    case "subagent":
      return ["Helper", first(data.title)];
    case "reasoning":
      return ["Thinking", null];
    case "message":
      return ["Says", first(data.text)];
    case "status":
      return [phases[first(data.phase)] ?? "Working", null];
    default:
      return ["Working", null];
  }
}

/** The last thing every running job did. From the end of each log, so it costs the same for a long one. */
export async function readDoing(hub: Hub, p: Principal, f: Filter): Promise<Doing[]> {
  const live = await hub.db
    .select({ id: job.id })
    .from(job)
    .innerJoin(project, own(project, job.organizationId, job.projectId))
    .where(and(scope(p, f), inArray(job.state, ["assigned", "running"])))
    .limit(200);
  if (!live.length) return [];
  const rows = await hub.db.execute<{
    job_id: string;
    type: JobEventType;
    data: Record<string, unknown>;
    at: string;
    plan: string | null;
  }>(sql`
    select j.id as job_id, e.type, e.data, e.at::text, plan.text as plan
    from jsonb_array_elements_text(${JSON.stringify(live.map((r) => r.id))}::jsonb) j(id)
    cross join lateral (
      select type, data, at from job_event
      where organization_id = ${p.organizationId} and job_id = j.id
        and type in ('command','file_change','tool','subagent','reasoning','message','status')
      order by seq desc limit 1) e
    left join lateral (
      select data->>'text' as text from (
        select type, data, seq from job_event
        where organization_id = ${p.organizationId} and job_id = j.id order by seq desc limit 400) recent
      where type = 'plan' order by seq desc limit 1) plan on true`);
  return rows.map((r) => {
    const [words, what] = doing(r.type, r.data);
    const steps = r.plan?.match(/^\s*(?:[-*]|\d+\.)\s*\[[ x~-]\]/gim) ?? [];
    return {
      jobId: r.job_id,
      words,
      what,
      at: new Date(r.at).toISOString(),
      plan: steps.length
        ? { done: steps.filter((s) => /\[x\]/i.test(s)).length, of: steps.length }
        : null,
    };
  });
}
