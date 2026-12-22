import { jobMachine } from "@lictory/shift-contracts";
import type { JobDetail } from "@lictory/shift-contracts/api";
import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import { change, job, jobChange, profile, project } from "../db/schema.ts";
import { actor, refresh, requireProject, type Principal } from "./access.ts";
import { newId, notFound, own, ShiftError, write, type Hub } from "./core.ts";
import { cancelLocked, jobName, saveJob } from "./jobs.ts";

// One task given to several agents: the jobs stand beside each other until a person keeps one.

/** Keeps this job's result and drops the others. Its pull request opens now, theirs never do. */
export const keepJob = (hub: Hub, principal: Principal, id: string) =>
  write(hub, principal.organizationId, async (w) => {
    const now = await refresh(w.tx, principal);
    const [found] = await w.tx
      .select({ projectId: job.projectId, groupId: job.groupId })
      .from(job)
      .where(own(job, w.organizationId, id));
    if (!found) throw notFound("job");
    const target = await requireProject(w.tx, now, found.projectId, "steerJob").catch((error) => {
      throw error instanceof ShiftError && error.kind === "not_found" ? notFound("job") : error;
    });
    if (!found.groupId) throw new ShiftError("conflict", "Only one agent works on this task.");
    await w.tx
      .select({ id: project.id })
      .from(project)
      .where(eq(project.id, target.id))
      .for("update");
    const rows = await w.tx
      .select()
      .from(job)
      .where(and(eq(job.organizationId, w.organizationId), eq(job.groupId, found.groupId)))
      .orderBy(asc(job.number))
      .for("update");
    const chosen = rows.find((row) => row.id === id)!;
    if (chosen.groupChoice === "kept") return;
    if (chosen.groupChoice === "dropped")
      throw new ShiftError("conflict", "Another agent's result was already kept.");
    if (jobMachine.allows(chosen.state, "retry"))
      throw new ShiftError("conflict", "This job has no result to keep. Try it again first.");
    const by = actor(now);
    for (const row of rows) {
      if (row === chosen) continue;
      if (jobMachine.allows(row.state, "cancel"))
        await cancelLocked(w, row, by, `${jobName(target.key, chosen.number)} was kept.`);
      await saveJob(w, row, { groupChoice: "dropped" });
    }
    await saveJob(w, chosen, { groupChoice: "kept" });
    const [made] = await w.tx
      .select({ headSha: change.headSha })
      .from(change)
      .where(
        and(
          eq(change.organizationId, w.organizationId),
          eq(change.jobId, id),
          isNotNull(change.headSha),
        ),
      );
    if (made)
      await w.enqueue("change.publish", newId("kept"), { jobId: id, headSha: made.headSha });
    await w.audit(
      by,
      "job.keep",
      { kind: "job", id, name: jobName(target.key, chosen.number) },
      { over: rows.filter((r) => r !== chosen).map((r) => jobName(target.key, r.number)) },
    );
  });

export async function readPeers(
  hub: Hub,
  organizationId: string,
  groupId: string,
): Promise<JobDetail["peers"]> {
  const total = (field: "additions" | "deletions") =>
    sql<number>`coalesce((select sum((f->>${field})::int) from jsonb_array_elements(${jobChange.files}) f), 0)::int`;
  const rows = await hub.db
    .select({
      job,
      key: project.key,
      agent: profile.name,
      files: sql<number>`coalesce(jsonb_array_length(${jobChange.files}), 0)`,
      additions: total("additions"),
      deletions: total("deletions"),
    })
    .from(job)
    .innerJoin(project, own(project, job.organizationId, job.projectId))
    .innerJoin(profile, own(profile, job.organizationId, job.profileId))
    .leftJoin(
      jobChange,
      and(eq(jobChange.jobId, job.id), eq(jobChange.organizationId, job.organizationId)),
    )
    .where(and(eq(job.organizationId, organizationId), eq(job.groupId, groupId)))
    .orderBy(asc(job.number));
  return rows.map(({ job: j, key, ...rest }) => ({
    id: j.id,
    name: jobName(key, j.number),
    state: j.state,
    choice: j.groupChoice,
    costMicroUsd: j.costMicroUsd,
    startedAt: j.startedAt?.toISOString() ?? null,
    endedAt: j.endedAt?.toISOString() ?? null,
    ...rest,
  }));
}
