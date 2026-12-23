import { scheduleInput } from "@lictory/shift-contracts";
import { CronExpressionParser } from "cron-parser";
import { and, eq, isNull, like, lte, sql } from "drizzle-orm";
import type { z } from "zod";
import { organization } from "../db/auth-schema.ts";
import { job, modelConnection, agent, project, schedule } from "../db/schema.ts";
import {
  actor,
  loadPerson,
  readableProjects,
  refresh,
  requireProject,
  type Principal,
} from "./access.ts";
import {
  databaseNow,
  logError,
  hash,
  newId,
  notFound,
  ShiftError,
  write,
  writer,
  type Actor,
  type Hub,
  type Write,
} from "./core.ts";
import { signOnProblem } from "./settings.ts";
import { availability } from "./eligibility.ts";
import { checkKey, createJob, jobName } from "./jobs.ts";

type Input = z.output<typeof scheduleInput>;
type Row = typeof schedule.$inferSelect;
export function nextRuns(
  { cron, timeZone }: Pick<Input, "cron" | "timeZone">,
  from = new Date(),
  count = 5,
) {
  try {
    new Intl.DateTimeFormat("en", { timeZone }).resolvedOptions();
    if (
      cron.trim().split(/\s+/).length !== 5 ||
      /[^0-9a-z*,/\s-]/i.test(cron) ||
      /h/i.test(cron.replace(/thu/gi, ""))
    )
      throw new Error();
    const clock = CronExpressionParser.parse(cron.trim(), { tz: timeZone, currentDate: from });
    return Array.from({ length: count }, () => clock.next().toDate());
  } catch {
    throw new ShiftError(
      "invalid",
      "Use five cron fields and a valid time zone such as Europe/Paris.",
    );
  }
}
const where = (org: string, id: string) =>
  and(eq(schedule.organizationId, org), eq(schedule.id, id));
export async function listSchedules(hub: Hub, p: Principal, projectId?: string) {
  const rows = await hub.db
    .select({ s: schedule })
    .from(schedule)
    .innerJoin(project, eq(project.id, schedule.projectId))
    .where(
      and(
        eq(schedule.organizationId, p.organizationId),
        readableProjects(p),
        projectId ? eq(schedule.projectId, projectId) : undefined,
      ),
    )
    .orderBy(schedule.createdAt);
  return rows.map(({ s }) => s);
}
export async function readSchedule(hub: Hub, p: Principal, id: string) {
  const [row] = await hub.db
    .select({ s: schedule })
    .from(schedule)
    .innerJoin(project, eq(project.id, schedule.projectId))
    .where(and(where(p.organizationId, id), readableProjects(p)));
  if (!row) throw notFound("schedule");
  return row.s;
}
async function lockProject(w: Write, id: string) {
  const [p] = await w.tx
    .select()
    .from(project)
    .where(and(eq(project.organizationId, w.organizationId), eq(project.id, id)))
    .for("update");
  if (!p) throw notFound("project");
  return p;
}
async function find(w: Write, id: string) {
  const [row] = await w.tx.select().from(schedule).where(where(w.organizationId, id));
  if (!row) throw notFound("schedule");
  return row;
}
export function saveSchedule(
  hub: Hub,
  principal: Principal,
  input: Input,
  id?: string,
  key?: string,
) {
  return write(hub, principal.organizationId, async (w) => {
    const now = await refresh(w.tx, principal);
    const p = await lockProject(w, input.projectId);
    await requireProject(w.tx, now, p.id, "manageProject");
    const by = actor(now);
    const scheduleId = checkKey(key) ? "sch" + hash(JSON.stringify([p.id, key])) : newId("sch");
    if (id) {
      if ((await find(w, id)).projectId !== p.id) throw notFound("schedule");
    } else if (key) {
      const [existing] = await w.tx
        .select()
        .from(schedule)
        .where(and(where(w.organizationId, scheduleId), eq(schedule.projectId, p.id)));
      if (existing) {
        if (JSON.stringify(scheduleInput.parse(existing)) !== JSON.stringify(input))
          throw new ShiftError(
            "conflict",
            "This schedule differs. Update it by ID or use a new key.",
          );
        return { ...existing, created: false };
      }
    }
    if (p.lictoryConnectionId || p.archivedAt)
      throw new ShiftError("conflict", "Choose an active project managed by Shift.");
    const chosen = input.agentId ?? p.defaultAgentId;
    if (!chosen) throw new ShiftError("invalid", "Choose an agent for this schedule.");
    const [available] = await w.tx
      .select({ agent, connection: modelConnection })
      .from(agent)
      .leftJoin(
        modelConnection,
        and(
          eq(modelConnection.id, agent.connectionId),
          eq(modelConnection.organizationId, w.organizationId),
        ),
      )
      .where(
        and(
          eq(agent.organizationId, w.organizationId),
          eq(agent.id, chosen),
          isNull(agent.archivedAt),
        ),
      );
    if (!available) throw notFound("agent");
    const { problem } = (await availability(w.tx, w.organizationId, [p.id]))(p, available, {
      sourceKind: "schedule",
      requestedBy: by.id,
      requestedByToken: null,
    });
    if (input.enabled && problem) throw new ShiftError("invalid", problem);
    const [next] = nextRuns(input, await databaseNow(w.tx), 1);
    const data = {
      ...input,
      ownerUserId: by.id,
      nextRunAt: input.enabled ? next : null,
      problem: null,
      skipped: 0,
    };
    const [saved] = id
      ? await w.tx.update(schedule).set(data).where(where(w.organizationId, id)).returning()
      : await w.tx
          .insert(schedule)
          .values({ ...data, id: scheduleId, organizationId: w.organizationId })
          .returning();
    await w.audit(
      by,
      id ? "schedule.update" : "schedule.create",
      { kind: "schedule", id: saved!.id },
      { projectId: p.id, enabled: input.enabled },
    );
    await w.notify("project", p.id, p.id);
    return { ...saved!, created: !id };
  });
}
export function deleteSchedule(hub: Hub, principal: Principal, id: string) {
  return write(hub, principal.organizationId, async (w) => {
    const now = await refresh(w.tx, principal);
    const row = await find(w, id);
    await lockProject(w, row.projectId);
    await requireProject(w.tx, now, row.projectId, "manageProject");
    await w.tx.delete(schedule).where(where(w.organizationId, id));
    await w.audit(actor(now), "schedule.delete", { kind: "schedule", id });
    await w.notify("project", row.projectId, row.projectId);
  });
}
const clock: Actor = { kind: "system", id: "clock", name: "Schedule" };
/** Only a person can set this right, so the schedule goes off. Everything else passes. */
class NeedsPerson extends ShiftError {}
export const ownerLeft = "Its owner left. Save it to become its owner.";

/** Starts the job of one occurrence, or says why it starts none. The project is locked, and the owner before the schedule. */
async function launch(w: Write, s: Row, at: Date, by: Actor): Promise<{ jobId: string } | string> {
  const owner = await loadPerson(w.tx, w.organizationId, s.ownerUserId, true);
  if (!owner) throw new NeedsPerson("forbidden", ownerLeft);
  const p = await requireProject(w.tx, owner, s.projectId, "manageProject").catch(() => {
    throw new NeedsPerson(
      "forbidden",
      `${owner.name} can no longer manage this project. Save the schedule to become its owner.`,
    );
  });
  if (p.pausedAt) return "The project was paused.";
  const away = await signOnProblem(w.tx, w.organizationId, s.ownerUserId);
  if (away) return away;
  const [active] = await w.tx
    .select({ number: job.number })
    .from(job)
    .where(
      and(
        eq(job.organizationId, w.organizationId),
        eq(job.projectId, p.id),
        eq(job.sourceKind, "schedule"),
        like(job.sourceKey, s.id + ":%"),
        isNull(job.endedAt),
      ),
    )
    .limit(1);
  if (active) return `${jobName(p.key, active.number)} from an earlier run has not ended.`;
  const result = await createJob(
    w,
    p,
    {
      title: s.title,
      task: s.task,
      agentId: s.agentId,
      interactive: false,
      baseBranch: null,
      requestedBy: s.ownerUserId,
      source: { kind: "schedule", key: s.id + ":" + at.toISOString(), label: s.title },
    },
    by,
  );
  await w.tx
    .update(schedule)
    .set({ lastRunAt: at, lastJobId: result.job.id, problem: null, skipped: 0 })
    .where(where(w.organizationId, s.id));
  await w.audit(
    by,
    "schedule.run",
    { kind: "schedule", id: s.id },
    { owner: s.ownerUserId, jobId: result.job.id, at },
  );
  return { jobId: result.job.id };
}
export function runNow(hub: Hub, principal: Principal, id: string) {
  return write(hub, principal.organizationId, async (w) => {
    const now = await refresh(w.tx, principal);
    const { projectId } = await find(w, id);
    await lockProject(w, projectId);
    await requireProject(w.tx, now, projectId, "manageProject");
    const started = await launch(w, await find(w, id), await databaseNow(w.tx), actor(now));
    if (typeof started === "string") throw new ShiftError("conflict", started);
    return started.jobId;
  });
}
export async function runSchedules(hub: Hub) {
  for (const { id: org } of await hub.db.select({ id: organization.id }).from(organization)) {
    const due = and(
      eq(schedule.organizationId, org),
      eq(schedule.enabled, true),
      lte(schedule.nextRunAt, sql`now()`),
    );
    const rows = await hub.db
      .select({
        id: schedule.id,
        projectId: schedule.projectId,
        ownerUserId: schedule.ownerUserId,
      })
      .from(schedule)
      .where(due)
      .orderBy(schedule.nextRunAt)
      .limit(100);
    // One schedule that cannot be read must not keep the others from running.
    for (const row of rows)
      await runDue(hub, org, row).catch((error) =>
        logError(error, { task: "schedule", schedule: row.id }),
      );
  }
}
/** How soon an occurrence that failed is tried again, unless the next one comes first. */
const AGAIN_MS = 5 * 60_000;
const runDue = (
  hub: Hub,
  org: string,
  { id, projectId, ownerUserId }: Pick<Row, "id" | "projectId" | "ownerUserId">,
) =>
  write(hub, org, async (w) => {
    await lockProject(w, projectId);
    // Removing a member locks them first and their schedules then. So does this.
    await loadPerson(w.tx, org, ownerUserId, true);
    const [s] = await w.tx
      .select()
      .from(schedule)
      .where(
        and(
          where(org, id),
          eq(schedule.ownerUserId, ownerUserId),
          schedule.enabled,
          lte(schedule.nextRunAt, sql`now()`),
        ),
      )
      .for("update", { skipLocked: true });
    if (!s) return;
    const now = await databaseNow(w.tx);
    const set = (values: Partial<Row>) => w.tx.update(schedule).set(values).where(where(org, id));
    try {
      const [next] = nextRuns(s, now, 1);
      // What fails inside leaves nothing behind, and its reason is still written down.
      const started = await w.tx
        .transaction((tx) => launch(writer(tx, org), s, s.nextRunAt!, clock))
        .catch((error) => {
          if (!(error instanceof ShiftError) || error instanceof NeedsPerson) throw error;
          return { problem: error.message };
        });
      if (typeof started === "string")
        await set({ nextRunAt: next, problem: started, skipped: s.skipped + 1 });
      else if ("problem" in started) {
        const again = new Date(now.getTime() + AGAIN_MS);
        const over = again >= next!;
        await set({
          nextRunAt: over ? next : again,
          problem: started.problem,
          skipped: s.skipped + (over ? 1 : 0),
        });
      } else await set({ nextRunAt: next });
    } catch (error) {
      if (!(error instanceof ShiftError)) throw error;
      await set({ enabled: false, nextRunAt: null, problem: error.message });
      await w.audit(clock, "schedule.pause", { kind: "schedule", id }, { problem: error.message });
    }
    await w.notify("project", projectId, projectId);
  });
