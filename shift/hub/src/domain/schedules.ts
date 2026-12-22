import { scheduleInput } from "@lictory/shift-contracts";
import { CronExpressionParser } from "cron-parser";
import { and, eq, isNull, like, lte, sql } from "drizzle-orm";
import type { z } from "zod";
import { organization } from "../db/auth-schema.ts";
import { job, modelConnection, profile, project, schedule } from "../db/schema.ts";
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
  newId,
  notFound,
  ShiftError,
  write,
  type Actor,
  type Hub,
  type Write,
} from "./core.ts";
import { credentialProblem } from "./model-access.ts";
import { createJob } from "./jobs.ts";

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
export function saveSchedule(hub: Hub, principal: Principal, input: Input, id?: string) {
  return write(hub, principal.organizationId, async (w) => {
    const now = await refresh(w.tx, principal);
    const p = await lockProject(w, input.projectId);
    await requireProject(w.tx, now, p.id, "manageProject");
    if (id && (await find(w, id)).projectId !== p.id) throw notFound("schedule");
    if (p.lictoryConnectionId || p.archivedAt)
      throw new ShiftError("conflict", "Choose an active project managed by Shift.");
    const chosen = input.profileId ?? p.defaultProfileId;
    if (!chosen) throw new ShiftError("invalid", "Choose a profile for this schedule.");
    const [available] = await w.tx
      .select({ profile, connection: modelConnection })
      .from(profile)
      .leftJoin(
        modelConnection,
        and(
          eq(modelConnection.id, profile.connectionId),
          eq(modelConnection.organizationId, w.organizationId),
        ),
      )
      .where(
        and(
          eq(profile.organizationId, w.organizationId),
          eq(profile.id, chosen),
          isNull(profile.archivedAt),
        ),
      );
    if (!available) throw notFound("profile");
    const by = actor(now);
    const problem = credentialProblem(available.profile, available.connection, {
      sourceKind: "schedule",
      requestedBy: by.id,
      requestedByToken: null,
    });
    if (input.enabled && problem) throw new ShiftError("invalid", problem);
    const [next] = nextRuns(input, await databaseNow(w.tx), 1);
    const data = { ...input, ownerUserId: by.id, nextRunAt: input.enabled ? next : null };
    const [saved] = id
      ? await w.tx.update(schedule).set(data).where(where(w.organizationId, id)).returning()
      : await w.tx
          .insert(schedule)
          .values({ ...data, id: newId("sch"), organizationId: w.organizationId })
          .returning();
    await w.audit(
      by,
      id ? "schedule.update" : "schedule.create",
      { kind: "schedule", id: saved!.id },
      { projectId: p.id, enabled: input.enabled },
    );
    await w.notify("project", p.id, p.id);
    return saved!;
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
async function launch(w: Write, s: Row, at: Date, by: Actor) {
  const owner = await loadPerson(w.tx, w.organizationId, s.ownerUserId, true);
  if (!owner)
    throw new ShiftError(
      "forbidden",
      "The schedule owner left. Save the schedule as its new owner.",
    );
  const p = await requireProject(w.tx, owner, s.projectId, "manageProject");
  const [active] = await w.tx
    .select({ id: job.id })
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
  if (active || p.pausedAt) return null;
  const result = await createJob(
    w,
    p,
    {
      title: s.title,
      task: s.task,
      profileId: s.profileId,
      priority: "normal",
      interactive: false,
      baseBranch: null,
      requestedBy: s.ownerUserId,
      source: { kind: "schedule", key: s.id + ":" + at.toISOString(), label: s.title },
    },
    by,
  );
  await w.tx.update(schedule).set({ lastRunAt: at }).where(where(w.organizationId, s.id));
  await w.audit(
    by,
    "schedule.run",
    { kind: "schedule", id: s.id },
    { owner: s.ownerUserId, jobId: result.job.id, at },
  );
  return result.job.id;
}
export function runNow(hub: Hub, principal: Principal, id: string) {
  return write(hub, principal.organizationId, async (w) => {
    const now = await refresh(w.tx, principal);
    const { projectId } = await find(w, id);
    await lockProject(w, projectId);
    await requireProject(w.tx, now, projectId, "manageProject");
    const jobId = await launch(w, await find(w, id), await databaseNow(w.tx), actor(now));
    if (!jobId)
      throw new ShiftError("conflict", "Resume the project or wait for the previous job to end.");
    return jobId;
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
      .select({ id: schedule.id, projectId: schedule.projectId })
      .from(schedule)
      .where(due)
      .orderBy(schedule.nextRunAt)
      .limit(100);
    for (const { id, projectId } of rows)
      await write(hub, org, async (w) => {
        await lockProject(w, projectId);
        const [s] = await w.tx
          .select()
          .from(schedule)
          .where(and(due, eq(schedule.id, id)))
          .for("update", { skipLocked: true });
        if (!s) return;
        try {
          await launch(w, s, s.nextRunAt!, clock);
          const [nextRunAt] = nextRuns(s, await databaseNow(w.tx), 1);
          await w.tx.update(schedule).set({ nextRunAt }).where(where(org, id));
        } catch (error) {
          if (!(error instanceof ShiftError)) throw error;
          await w.tx
            .update(schedule)
            .set({ enabled: false, nextRunAt: null })
            .where(where(org, id));
          await w.audit(
            clock,
            "schedule.pause",
            { kind: "schedule", id },
            { problem: error.message },
          );
        }
        await w.notify("project", projectId, projectId);
      });
  }
}
