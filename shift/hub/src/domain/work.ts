import { jobMachine, liveAttemptStates } from "@lictory/shift-contracts";
import type {
  diffRequest,
  finishRequest,
  workRequest,
} from "@lictory/shift-contracts/node-protocol";
import { isPublished, type JobDiff } from "@lictory/shift-contracts/work";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { z } from "zod";
import type { Executor } from "../db/client.ts";
import { user } from "../db/auth-schema.ts";
import { attempt, job, jobChange, jobWork, project, type agent } from "../db/schema.ts";
import { readableProjects, type Principal } from "./access.ts";
import { updateChange } from "./changes.ts";
import { notFound, own, ShiftError, takesPush, type Hub, type Write } from "./core.ts";
import {
  jobName,
  moveJob,
  requireOpenPull,
  requireStartable,
  saveJob,
  steer,
  type JobRow,
} from "./jobs.ts";
import { matchesPath } from "./gates.ts";
import { ProtocolError, withLease, type NodeRow } from "./leases.ts";
import { policyOf } from "./settings.ts";
import { guardedSetups } from "./setup-paths.ts";

// The change an agent made: what people read of it, and its commits while the code host does not take them.

type AttemptRow = typeof attempt.$inferSelect;
type Lease = { attemptId: string; leaseToken: string };

export const saveDiff = (
  hub: Hub,
  by: NodeRow,
  attemptId: string,
  { leaseToken, ...change }: z.output<typeof diffRequest>,
) =>
  withLease(hub, by, { attemptId, leaseToken }, async (w, row) => {
    if (row.sourceKind === "review")
      throw new ProtocolError("invalid", "Review jobs have no change.");
    const values = { ...change, attemptId, updatedAt: sql`now()` };
    await w.tx
      .insert(jobChange)
      .values({ jobId: row.id, organizationId: w.organizationId, ...values })
      .onConflictDoUpdate({ target: jobChange.jobId, set: values });
    await w.notify("job", row.id, row.projectId);
  });

/** Which of these jobs are over, so a machine short of room knows whose files may go. */
export const endedJobs = (hub: Hub, by: NodeRow, lease: Lease, ids: string[]): Promise<string[]> =>
  withLease(hub, by, lease, async (w) => {
    const rows = await w.tx
      .select({ id: job.id, state: job.state })
      .from(job)
      .where(and(eq(job.organizationId, w.organizationId), inArray(job.id, ids)));
    return rows.filter((r) => !jobMachine.allows(r.state, "cancel")).map((r) => r.id);
  });

async function visible(hub: Hub, principal: Principal, id: string) {
  const [found] = await hub.db
    .select({
      projectId: project.id,
      setupCommand: project.setupCommand,
      key: project.key,
      number: job.number,
      branch: job.branch,
      organizationId: project.organizationId,
      source: job.sourceKind,
      policy: project.policy,
    })
    .from(job)
    .innerJoin(project, own(project, job.organizationId, job.projectId))
    .where(and(own(job, principal.organizationId, id), readableProjects(principal)));
  if (!found) throw notFound("job");
  return found;
}
const changeOf = (principal: Principal, id: string) =>
  and(eq(jobChange.organizationId, principal.organizationId), eq(jobChange.jobId, id));

export async function readDiff(hub: Hub, principal: Principal, id: string): Promise<JobDiff> {
  const target = await visible(hub, principal, id);
  const [found] = await hub.db
    .select({
      base: jobChange.base,
      head: jobChange.head,
      attemptId: jobChange.attemptId,
      live: sql<boolean>`coalesce(${inArray(attempt.state, [...liveAttemptStates])}, false)`,
      files: jobChange.files,
      truncated: jobChange.truncated,
    })
    .from(jobChange)
    .leftJoin(attempt, own(attempt, jobChange.organizationId, jobChange.attemptId))
    .where(changeOf(principal, id));
  if (!found)
    return {
      base: null,
      head: null,
      attemptId: null,
      live: false,
      files: [],
      truncated: false,
      protected: [],
    };
  const [policy, setups] = await Promise.all([
    policyOf(hub.db, target),
    guardedSetups(hub.db, target.organizationId, [
      { id: target.projectId, setupCommand: target.setupCommand },
    ]),
  ]);
  const protectedPaths = [...policy.protectedPaths, ...(setups.get(target.projectId) ?? [])];
  return {
    ...found,
    protected: found.files
      .filter(
        (f) =>
          // What people changed in their own pull request is theirs to know.
          (target.source !== "pull" || f.byAgent) &&
          protectedPaths.some(
            (p) => matchesPath(p, f.path) || (f.previousPath && matchesPath(p, f.previousPath)),
          ),
      )
      .map((f) => f.path),
  };
}

/** The whole change as a mailbox for `git am`. */
export async function readPatch(hub: Hub, principal: Principal, id: string) {
  const { key, number, branch } = await visible(hub, principal, id);
  const [found] = await hub.db
    .select({ patch: jobChange.patch, files: sql<number>`jsonb_array_length(${jobChange.files})` })
    .from(jobChange)
    .where(changeOf(principal, id));
  if (!found?.files) throw new ShiftError("not_found", "This job has not changed anything.");
  if (found.patch === null)
    throw new ShiftError(
      "not_found",
      `There is no patch of this change: it is too large or was removed. Look at the branch ${branch}.`,
    );
  // One character is one byte: a patch may hold files in any encoding.
  return { name: `${jobName(key, number)}.patch`, patch: Buffer.from(found.patch, "latin1") };
}

const mine = (w: Write, row: JobRow) =>
  and(eq(jobWork.organizationId, w.organizationId), eq(jobWork.jobId, row.id));
/** The host has the work, so nobody needs it here. */
export const dropWork = (w: Write, row: JobRow) => w.tx.delete(jobWork).where(mine(w, row));

/** Takes commits the code host did not. The next attempt starts from them. */
export const keepWork = (
  hub: Hub,
  by: NodeRow,
  attemptId: string,
  { leaseToken, base, head }: z.output<typeof workRequest>,
  bundle: Buffer,
) =>
  withLease(hub, by, { attemptId, leaseToken }, async (w, row) => {
    if (row.sourceKind === "review")
      throw new ProtocolError("invalid", "Review jobs have no work to keep.");
    const values = { attemptId, base, head, bundle, createdAt: sql`now()` };
    await w.tx
      .insert(jobWork)
      .values({ jobId: row.id, organizationId: w.organizationId, ...values })
      .onConflictDoUpdate({ target: jobWork.jobId, set: values });
    await saveJob(w, row, {
      checkpointRef: null,
      checkpointSha: head,
      ...(head !== row.checkpointSha && { recoveries: 0 }),
    });
  });

export const readWork = (hub: Hub, by: NodeRow, lease: Lease): Promise<Buffer> =>
  withLease(hub, by, lease, async (w, row) => {
    const [found] = await w.tx.select({ bundle: jobWork.bundle }).from(jobWork).where(mine(w, row));
    if (!found) throw new ProtocolError("invalid", "The hub no longer has it.");
    return Buffer.from(found.bundle);
  });

/** Where the next attempt finds what the last one saved. */
export async function savedWork(w: Write, row: JobRow) {
  const [kept] = await w.tx.select({ head: jobWork.head }).from(jobWork).where(mine(w, row));
  return kept
    ? { resumeRef: null, resumeSha: kept.head }
    : { resumeRef: row.checkpointRef, resumeSha: row.checkpointSha };
}

/**
 * What the job's branch held when Shift last looked. Null: nothing to hold on to, or a person sent
 * the job back since, who decides about the branch as it is now.
 */
export async function lastBranch(w: Write, row: JobRow): Promise<string | null> {
  if (
    row.sourceKind !== "pull" &&
    (row.nextReason === "retry" || (row.nextReason === "follow_up" && !row.followUps))
  )
    return null;
  const [last] = await w.tx
    .select({
      sha: sql<string>`case when ${attempt.publication} in ('updated','unchanged','emptied')
        then coalesce(${attempt.headSha}, ${attempt.startSha}) else ${attempt.startSha} end`,
    })
    .from(attempt)
    .where(
      and(
        eq(attempt.organizationId, w.organizationId),
        eq(attempt.jobId, row.id),
        isNotNull(attempt.startedAt),
      ),
    )
    .orderBy(desc(attempt.generation))
    .limit(1);
  return last?.sha ?? null;
}

/** What every commit of this attempt says it came from. */
export async function trailers(
  w: Write,
  row: JobRow,
  key: string,
  chosen: Pick<typeof agent.$inferSelect, "name" | "model">,
): Promise<string[]> {
  const [person] = row.requestedBy
    ? await w.tx.select({ name: user.name }).from(user).where(eq(user.id, row.requestedBy))
    : [];
  return Object.entries({
    "Shift-Job": jobName(key, row.number),
    "Shift-Requested-By": person?.name,
    "Shift-Agent": chosen.name,
    "Shift-Model": chosen.model,
  }).flatMap(([name, value]) => (value ? [`${name}: ${value.replace(/\s+/g, " ").trim()}`] : []));
}

/** Notes what became of an attempt's work, after the push itself was recorded. */
export async function recordPublication(
  w: Write,
  row: JobRow,
  held: AttemptRow,
  input: Pick<z.output<typeof finishRequest>, "publication" | "headSha" | "held">,
): Promise<void> {
  const { publication = null, headSha = null, held: problem } = input;
  await w.tx
    .update(attempt)
    .set({ publication: problem ? "kept" : publication, headSha })
    .where(own(attempt, w.organizationId, held.id));
  if (problem) return void (await updateChange(w, row.id, { problem }));
  if (!publication || publication === "kept") return;
  const gone = await dropWork(w, row).returning({ id: jobWork.jobId });
  if (gone.length) await saveJob(w, row, { checkpointSha: null });
}

/** Work the code host does not show, by job. What it proves about its own commit is no proof of that. */
export async function unpublished(
  db: Executor,
  organizationId: string,
  jobIds: string[],
): Promise<Map<string, string>> {
  if (!jobIds.length) return new Map();
  const rows = await db
    .selectDistinctOn([attempt.jobId], {
      jobId: attempt.jobId,
      publication: attempt.publication,
      state: attempt.state,
    })
    .from(attempt)
    .where(
      and(
        eq(attempt.organizationId, organizationId),
        inArray(attempt.jobId, jobIds),
        isNotNull(attempt.publication),
      ),
    )
    .orderBy(attempt.jobId, desc(attempt.generation));
  return new Map(
    rows.flatMap(({ jobId, publication, state }) => {
      const blocker = isPublished(publication)
        ? null
        : publication === "emptied"
          ? "The agent took this change back. There is nothing to merge."
          : `The code host does not have the newest work. ${publishable({ publication, state }) ? "Publish it again" : "Retry the job"} first.`;
      return blocker ? [[jobId, blocker] as const] : [];
    }),
  );
}
/** A failed capture may leave only an older checkpoint. It must go back to the agent. */
export const publishable = (last?: { publication: string | null; state: string | null }): boolean =>
  last?.publication === "kept" && last.state === "completed";
/** Whether publishing again could bring the host something it does not have. */
export async function mayPublish(db: Executor, organizationId: string, jobId: string) {
  const [latest] = await db
    .select({ publication: attempt.publication, state: attempt.state })
    .from(attempt)
    .where(
      and(
        eq(attempt.organizationId, organizationId),
        eq(attempt.jobId, jobId),
        isNotNull(attempt.publication),
      ),
    )
    .orderBy(desc(attempt.generation))
    .limit(1);
  return publishable(latest);
}

/** Brings saved work to the host again, without the agent. */
export const publishJob = (hub: Hub, principal: Principal, jobId: string) =>
  steer(hub, principal, jobId, async (w, row, by, target) => {
    requireStartable(target);
    await requireOpenPull(w, row);
    if (
      jobMachine.allows(row.state, "publish") &&
      !(takesPush(hub, target) && (await mayPublish(w.tx, w.organizationId, jobId)))
    )
      throw new ShiftError("conflict", jobMachine.steps.publish.refused);
    await moveJob(
      w,
      row,
      "publish",
      "queued",
      { nextReason: "publish", recoveries: 0, notBefore: null, error: null },
      by,
    );
    await w.audit(by, "job.publish", { kind: "job", id: row.id });
  });
