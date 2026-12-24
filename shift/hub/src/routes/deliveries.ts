import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { job, outbox, project } from "../db/schema.ts";
import { actor, readableProjects, refresh, requireCan } from "../domain/access.ts";
import { notFound, write } from "../domain/core.ts";
import { jobName } from "../domain/jobs.ts";
import { failedOutside } from "../domain/outages.ts";
import { redact } from "../hosts/http.ts";
import { body, done, router } from "./kit.ts";

const step = z.object({
  step: z.enum(["retry", "dismiss"]),
  /** Absent: all of them. */
  id: z.string().optional(),
});

export const deliveries = router()
  .get("/deliveries", async (c) => {
    const { principal, hub } = c.var;
    requireCan(principal, "manageOrganization");
    const org = principal.organizationId;
    const failed = await hub.db
      .select({
        id: outbox.id,
        kind: outbox.kind,
        attempts: outbox.attempts,
        failedAt: outbox.runAt,
        error: outbox.error,
        jobId: job.id,
        number: job.number,
        // The administrator may not see into a private project.
        project: { id: project.id, key: project.key, name: project.name },
      })
      .from(outbox)
      .leftJoin(job, and(eq(job.organizationId, org), sql`${job.id} = ${outbox.payload}->>'jobId'`))
      .leftJoin(
        project,
        and(
          eq(project.organizationId, org),
          sql`${project.id} = coalesce(${job.projectId}, ${outbox.payload}->>'projectId')`,
          readableProjects(principal),
        ),
      )
      .where(and(failedOutside(org), eq(outbox.state, "failed")))
      .orderBy(desc(outbox.runAt))
      .limit(100);
    return c.json({
      failed: failed.map(({ jobId, number, project, error, ...row }) => ({
        ...row,
        error: error && redact(error),
        project: project && { id: project.id, name: project.name },
        job: project && jobId ? { id: jobId, name: jobName(project.key, number!) } : null,
      })),
    });
  })
  .post("/deliveries/steps", body(step), async (c) => {
    const { principal, hub } = c.var;
    const { step, id } = c.req.valid("json");
    await write(hub, principal.organizationId, async (w) => {
      const now = await refresh(w.tx, principal);
      requireCan(now, "manageOrganization");
      const saved = await w.tx
        .update(outbox)
        .set(
          step === "retry"
            ? { state: "queued", attempts: 0, runAt: new Date(), error: null }
            : { state: "dismissed" },
        )
        .where(
          and(
            failedOutside(w.organizationId),
            eq(outbox.state, "failed"),
            id ? eq(outbox.id, id) : undefined,
          ),
        )
        .returning({ id: outbox.id, kind: outbox.kind });
      if (!saved.length) throw notFound("failed delivery");
      const { id: first, kind } = saved[0]!;
      await w.audit(
        actor(now),
        "delivery." + step,
        { kind: "delivery", id: id ?? "all", name: id ? kind : `${saved.length} deliveries` },
        id ? {} : { ids: saved.map((s) => s.id).slice(0, 200), count: saved.length },
      );
      if (step === "retry") await w.notify("outbox", first);
    });
    return c.json(done);
  });
