import { jobMachine } from "@lictory/shift-contracts";
import type { batchInput } from "@lictory/shift-contracts/automation";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { z } from "zod";
import { organization } from "../db/auth-schema.ts";
import { batch, job, project } from "../db/schema.ts";
import { actor, refresh, requireProject, type Principal } from "./access.ts";
import { databaseNow, newId, notFound, own, ShiftError, write, type Hub } from "./core.ts";
import { createJob, moveJob, cancelLocked, jobName, type JobRow } from "./jobs.ts";
import { load, runningStates } from "./views.ts";

export function startBatch(hub: Hub, p: Principal, input: z.output<typeof batchInput>) {
  return write(hub, p.organizationId, async (w) => {
    const now = await refresh(w.tx, p);
    const target = await requireProject(w.tx, now, input.projectId, "startJob");
    const by = actor(now);
    const id = newId("batch");
    const endAt = input.endAt ? new Date(input.endAt) : null;
    if (endAt && endAt <= (await databaseNow(w.tx)))
      throw new ShiftError("invalid", "Choose a future batch end time.");
    await w.tx
      .select({ id: project.id })
      .from(project)
      .where(own(project, w.organizationId, target.id))
      .for("update");
    await w.tx.insert(batch).values({
      id,
      organizationId: w.organizationId,
      projectId: target.id,
      endAt,
      limitMicroUsd: input.limitMicroUsd,
    });
    const rows: JobRow[] = [];
    for (const { after, ...task } of input.tasks) {
      const prior = after ? rows[after - 1] : null;
      if (after && !prior)
        throw new ShiftError(
          "invalid",
          "Use the number of an earlier task for after, starting at 1.",
        );
      const { job: row } = await createJob(
        w,
        target,
        {
          ...task,
          interactive: false,
          source: { kind: now.token ? "api" : "person", key: null },
          requestedBy: now.kind === "person" ? now.userId : null,
          requestedByToken: now.token?.id ?? null,
          batchId: id,
          priced: !!input.limitMicroUsd,
          ...(prior && { afterJobId: prior.id }),
        },
        by,
      );
      rows.push(row);
      if (prior)
        await moveJob(
          w,
          row,
          "hold",
          "held",
          { reason: "Waiting for " + jobName(target.key, prior.number) + " to complete." },
          by,
        );
    }
    await w.audit(
      by,
      "batch.start",
      { kind: "batch", id },
      { projectId: target.id, count: rows.length, endAt, limitMicroUsd: input.limitMicroUsd },
    );
    return { id };
  });
}
export async function collectBatch(hub: Hub, p: Principal, id: string) {
  const rows = await load(hub, p, eq(job.batchId, id), 100);
  if (!rows.length) throw notFound("batch");
  return {
    id,
    jobs: rows
      .toSorted((a, b) => a.row.job.number - b.row.job.number)
      .map(({ view, row: { job: j } }) => ({
        ...view,
        after: j.afterJobId,
        summary: j.summary,
        error: j.error,
      })),
  };
}

const clock = { id: "batch", name: "Batch", kind: "system" } as const;
export async function advanceBatches(hub: Hub) {
  for (const { id: org } of await hub.db.select({ id: organization.id }).from(organization)) {
    const active = await hub.db
      .selectDistinct({ id: batch.id })
      .from(batch)
      .innerJoin(job, and(eq(job.organizationId, org), eq(job.batchId, batch.id)))
      .where(
        and(
          eq(batch.organizationId, org),
          inArray(job.state, runningStates),
          sql`(${batch.endAt}<=now() or ${batch.limitMicroUsd} is not null or ${job.afterJobId} is not null)`,
        ),
      );
    for (const { id } of active)
      await write(hub, org, async (w) => {
        const [b] = await w.tx
          .select()
          .from(batch)
          .where(own(batch, org, id));
        if (!b) return;
        const rows = await w.tx
          .select()
          .from(job)
          .where(and(eq(job.organizationId, org), eq(job.batchId, id)))
          .orderBy(job.id)
          .for("update");
        const spent = rows.reduce((n, j) => n + (j.costMicroUsd ?? Infinity), 0);
        const stop =
          b.endAt && b.endAt <= (await databaseNow(w.tx))
            ? "Batch end time reached."
            : b.limitMicroUsd !== null && spent >= b.limitMicroUsd
              ? "Batch budget reached."
              : null;
        for (const row of rows) {
          if (stop && jobMachine.allows(row.state, "cancel"))
            await cancelLocked(w, row, clock, stop);
          else if (row.afterJobId && jobMachine.allows(row.state, "resume") && !row.stopped) {
            const prior = rows.find((j) => j.id === row.afterJobId);
            if (prior?.state === "completed")
              await moveJob(w, row, "resume", "queued", { afterJobId: null }, clock);
          }
        }
      });
  }
}
