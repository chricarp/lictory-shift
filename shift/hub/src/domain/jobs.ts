import {
  changeMachine,
  jobMachine,
  liveAttemptStates,
  requestMachine,
  type JobEventType,
  type JobSourceKind,
} from "@lictory/shift-contracts";
import { answerInput, startJobInput } from "@lictory/shift-contracts/api";
import { and, asc, count, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { z } from "zod";
import type { Executor, Transaction } from "../db/client.ts";
import {
  attempt,
  change,
  job,
  jobEvent,
  jobInput,
  jobRequest,
  modelConnection,
  pool,
  profile,
  project,
} from "../db/schema.ts";
import { actor, refresh, requireProject, type Principal, type ProjectRow } from "./access.ts";
import {
  newId,
  notFound,
  requireStep,
  ShiftError,
  write,
  type Actor,
  type Hub,
  type Write,
} from "./core.ts";
import { credentialProblem, requireOwnCredential } from "./model-access.ts";

export type JobRow = typeof job.$inferSelect;
export type Changes = Partial<typeof job.$inferInsert>;

// Lock order everywhere: project, then job, then attempt, then the rest.
export async function lockJob(
  tx: Transaction,
  organizationId: string,
  jobId: string,
): Promise<JobRow> {
  const [row] = await tx
    .select()
    .from(job)
    .where(and(eq(job.id, jobId), eq(job.organizationId, organizationId)))
    .for("update");
  if (!row) throw notFound("job");
  return row;
}

/** Saves a locked job and tells whoever is watching. */
export async function saveJob(w: Write, row: JobRow, set: Changes): Promise<JobRow> {
  const [saved] = await w.tx
    .update(job)
    .set({ ...set, updatedAt: sql`now()` })
    .where(eq(job.id, row.id))
    .returning();
  await w.notify("job", row.id, row.projectId);
  return saved!;
}

/** Appends to a locked job's log. */
export async function log(
  w: Write,
  row: JobRow,
  entries: { type: JobEventType; data: Record<string, unknown>; at?: Date }[],
): Promise<void> {
  if (!entries.length) return;
  const [next] = await w.tx
    .update(job)
    .set({ lastEventSeq: sql`${job.lastEventSeq} + ${entries.length}` })
    .where(eq(job.id, row.id))
    .returning({ last: job.lastEventSeq });
  const first = next!.last - entries.length + 1;
  await w.tx.insert(jobEvent).values(
    entries.map((e, i) => ({
      jobId: row.id,
      organizationId: row.organizationId,
      generation: row.generation,
      seq: first + i,
      type: e.type,
      data: e.data,
      at: e.at ?? new Date(),
    })),
  );
}

type Step = Parameters<typeof jobMachine.allows>[1];
/** Takes a declared step of a locked job, records it and saves whatever else it changes. */
export async function moveJob(
  w: Write,
  row: JobRow,
  step: Step,
  state: JobRow["state"],
  set: Changes = {},
  by?: Actor,
): Promise<JobRow> {
  requireStep(jobMachine, row.state, step);
  if (!jobMachine.steps[step].to.includes(state))
    throw new Error(`Step ${step} does not lead to ${state}.`);
  const ended = jobMachine.allows(state, "cancel") ? null : new Date();
  const saved = await saveJob(w, row, { state, reason: null, endedAt: ended, ...set });
  await log(w, saved, [
    {
      type: "state",
      data: {
        from: row.state,
        to: state,
        step,
        ...(saved.reason && { reason: saved.reason }),
        ...(by && { by: { id: by.id, name: by.name } }),
      },
    },
  ]);
  if (state === "queued") await w.notify("work", row.id, row.projectId);
  return saved;
}

const branchName = /^(?!-)(?!.*(?:\.\.|@\{|\/\/|\.lock(?:\/|$)))[A-Za-z0-9._/-]{1,200}(?<![./])$/;
const slug = (title: string) =>
  title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
export const jobName = (key: string, number: number) => `${key}-${number}`;

export type NewJob = {
  title: string;
  task: string;
  profileId: string | null;
  baseBranch: string | null;
  interactive: boolean;
  priority: JobRow["priority"];
  authority?: JobRow["authority"];
  source: { kind: JobSourceKind; key: string | null; url?: string | null; label?: string | null };
  /** The accountable person. Null only for a service account's own work. */
  requestedBy: string | null;
  requestedByToken?: string | null;
  /** An existing branch to work on, for work another system names itself. */
  branch?: string;
};

/** Creates a job, or returns the one this source already started. Authorization is the caller's. */
export async function createJob(
  w: Write,
  projectRow: Pick<ProjectRow, "id">,
  input: NewJob,
  by: Actor,
): Promise<{ job: JobRow; created: boolean }> {
  // The project row's lock makes the number, the deduplication and the policy check one step.
  const [target] = await w.tx
    .select()
    .from(project)
    .where(and(eq(project.id, projectRow.id), eq(project.organizationId, w.organizationId)))
    .for("update");
  if (!target) throw notFound("project");
  if (input.source.key !== null) {
    const [existing] = await w.tx
      .select()
      .from(job)
      .where(
        and(
          eq(job.projectId, target.id),
          eq(job.sourceKind, input.source.kind),
          eq(job.sourceKey, input.source.key),
        ),
      );
    if (existing) return { job: existing, created: false };
  }
  if (target.archivedAt)
    throw new ShiftError("conflict", "This project is archived. Restore it to start work.");
  const authority = input.authority ?? "shift";
  if (target.lictoryConnectionId && authority !== "lictory")
    throw new ShiftError("conflict", "Lictory decides about this project's work. Start it there.");

  const profileId = input.profileId ?? target.defaultProfileId;
  if (!profileId)
    throw new ShiftError("invalid", "Choose an agent profile, or set the project's default one.");
  const [chosen] = await w.tx
    .select({ profile, connection: modelConnection })
    .from(profile)
    .leftJoin(modelConnection, eq(modelConnection.id, profile.connectionId))
    .where(and(eq(profile.id, profileId), eq(profile.organizationId, w.organizationId)));
  if (!chosen) throw notFound("profile");
  const refused = credentialProblem(chosen.profile, chosen.connection, {
    sourceKind: input.source.kind,
    requestedBy: input.requestedBy,
    runBy: input.requestedBy,
    requestedByToken: input.requestedByToken ?? null,
  });
  if (refused) throw new ShiftError("invalid", refused);

  const baseBranch = input.baseBranch ?? target.defaultBranch;
  const number = target.nextJobNumber;
  const branch =
    input.branch ??
    [`shift/${target.key.toLowerCase()}-${number}`, slug(input.title)].filter(Boolean).join("-");
  if (!branchName.test(baseBranch) || !branchName.test(branch))
    throw new ShiftError("invalid", "This branch name is not valid.");
  if (branch === target.defaultBranch || branch === baseBranch)
    throw new ShiftError("invalid", "A job cannot work directly on its base branch.");
  await w.tx
    .update(project)
    .set({ nextJobNumber: number + 1 })
    .where(eq(project.id, target.id));

  const id = newId("job");
  const [row] = await w.tx
    .insert(job)
    .values({
      id,
      organizationId: w.organizationId,
      projectId: target.id,
      number,
      title: input.title,
      task: input.task,
      interactive: input.interactive,
      priority: input.priority,
      authority,
      sourceKind: input.source.kind,
      sourceKey: input.source.key,
      sourceUrl: input.source.url ?? null,
      sourceLabel: input.source.label ?? null,
      requestedBy: input.requestedBy,
      runBy: input.requestedBy,
      requestedByToken: input.requestedByToken ?? null,
      profileId,
      baseBranch,
      branch,
    })
    .returning();
  await w.tx
    .insert(change)
    .values({ jobId: id, organizationId: w.organizationId, projectId: target.id, branch });
  await log(w, row!, [
    { type: "created", data: { by: { id: by.id, name: by.name }, source: input.source.kind } },
  ]);
  await w.audit(
    by,
    "job.start",
    { kind: "job", id, name: jobName(target.key, number) },
    { projectId: target.id, source: input.source.kind, profileId, authority },
  );
  await w.notify("job", id, target.id);
  await w.notify("work", id, target.id);
  return { job: row!, created: true };
}

export function startJob(
  hub: Hub,
  principal: Principal,
  raw: z.input<typeof startJobInput>,
  idempotencyKey?: string,
): Promise<{ job: JobRow; created: boolean }> {
  const input = startJobInput.parse(raw);
  return write(hub, principal.organizationId, async (w) => {
    const now = await refresh(w.tx, principal);
    const target = await requireProject(w.tx, now, input.projectId, "startJob");
    const by = actor(now);
    return createJob(
      w,
      target,
      {
        ...input,
        source: {
          kind: now.kind === "person" && !now.token ? "person" : "api",
          key: idempotencyKey ? `${by.id}:${idempotencyKey}` : null,
        },
        requestedBy: now.kind === "person" ? now.userId : null,
        requestedByToken: now.token?.id ?? null,
      },
      by,
    );
  });
}

/** A token acts for a person, but is not that person asking. */
const runBy = (by: Actor | null) => ({
  runBy: by?.kind === "person" && !by.tokenId ? by.id : null,
});

/** Runs a person's act on a job they may steer, with the job locked. */
export function steer<T>(
  hub: Hub,
  principal: Principal,
  jobId: string,
  run: (w: Write, row: JobRow, by: Actor, project: ProjectRow) => Promise<T>,
): Promise<T> {
  return write(hub, principal.organizationId, async (w) => {
    const now = await refresh(w.tx, principal);
    const row = await lockJob(w.tx, principal.organizationId, jobId);
    const target = await requireProject(w.tx, now, row.projectId, "steerJob").catch((error) => {
      throw error instanceof ShiftError && error.kind === "not_found" ? notFound("job") : error;
    });
    return run(w, row, actor(now), target);
  });
}

type InputKind = (typeof jobInput.$inferSelect)["kind"];
export async function addInput(
  w: Write,
  row: JobRow,
  kind: InputKind,
  data: Record<string, unknown>,
  by: Actor,
): Promise<void> {
  const [next] = await w.tx
    .update(job)
    .set({ lastInputSeq: sql`${job.lastInputSeq} + 1` })
    .where(eq(job.id, row.id))
    .returning({ seq: job.lastInputSeq });
  await w.tx.insert(jobInput).values({
    jobId: row.id,
    organizationId: row.organizationId,
    seq: next!.seq,
    kind,
    data,
    userId: by.kind === "person" ? by.id : null,
  });
  await w.notify("input", row.id);
}

export const messageJob = (hub: Hub, principal: Principal, jobId: string, text: string) =>
  steer(hub, principal, jobId, async (w, row, by) => {
    requireStep(jobMachine, row.state, "message");
    await requireOwnCredential(w.tx, row, by);
    await addInput(w, row, "message", { text, from: by.name }, by);
    await log(w, row, [
      { type: "person_message", data: { text, by: { id: by.id, name: by.name } } },
    ]);
    await w.notify("job", row.id, row.projectId);
  });

export const interruptJob = (hub: Hub, principal: Principal, jobId: string) =>
  steer(hub, principal, jobId, async (w, row, by) => {
    requireStep(jobMachine, row.state, "interrupt");
    await addInput(w, row, "interrupt", {}, by);
  });

/** Ends an interactive job: its engine publishes what is there and stops. */
export const finishJob = (hub: Hub, principal: Principal, jobId: string) =>
  steer(hub, principal, jobId, async (w, row, by) => {
    if (!row.interactive)
      throw new ShiftError("conflict", "This job finishes by itself. Cancel it to stop it.");
    requireStep(jobMachine, row.state, "finish");
    await addInput(w, row, "finish", {}, by);
  });

export const holdJob = (hub: Hub, principal: Principal, jobId: string) =>
  steer(hub, principal, jobId, async (w, row, by) => {
    await moveJob(w, row, "hold", "held", { reason: `Held by ${by.name}.` }, by);
    await w.audit(by, "job.hold", { kind: "job", id: row.id });
  });

export const resumeJob = (hub: Hub, principal: Principal, jobId: string) =>
  steer(hub, principal, jobId, async (w, row, by, target) => {
    await requireStartable(w.tx, target);
    await moveJob(w, row, "resume", "queued", { ...runBy(by), recoveries: 0, notBefore: null }, by);
    await w.audit(by, "job.resume", { kind: "job", id: row.id });
  });

/** Ends the live attempt of a locked job. Its node learns at its next request and can change nothing more. */
export async function endAttempt(
  w: Write,
  row: JobRow,
  state: "canceled" | "lost" | "released" | "completed" | "failed",
  error: string | null = null,
): Promise<void> {
  await w.tx
    .update(attempt)
    .set({ state, error, endedAt: sql`now()` })
    .where(and(eq(attempt.jobId, row.id), inArray(attempt.state, [...liveAttemptStates])));
  const expired = await w.tx
    .update(jobRequest)
    .set({ state: "expired" })
    .where(and(eq(jobRequest.jobId, row.id), eq(jobRequest.state, "open")))
    .returning({ id: jobRequest.id });
  for (const { id } of expired) await w.notify("request", id, row.projectId);
  await w.notify("input", row.id);
}

export async function cancelLocked(
  w: Write,
  row: JobRow,
  by: Actor,
  reason: string | null = null,
): Promise<void> {
  requireStep(jobMachine, row.state, "cancel");
  await endAttempt(w, row, "canceled");
  await moveJob(w, row, "cancel", "canceled", { reason }, by);
  await w.audit(by, "job.cancel", { kind: "job", id: row.id });
}
export const cancelJob = (hub: Hub, principal: Principal, jobId: string) =>
  steer(hub, principal, jobId, (w, row, by) => cancelLocked(w, row, by));

async function requireStartable(
  _tx: Executor,
  target: Pick<ProjectRow, "archivedAt">,
): Promise<void> {
  if (target.archivedAt)
    throw new ShiftError("conflict", "This project is archived. Restore it to start work.");
}
const requireShift = (row: JobRow) => {
  if (row.authority !== "shift")
    throw new ShiftError("conflict", "Lictory decides about this job. Restart it there.");
};

/** Sends a finished agent back to its branch: with a person's words, or with red checks and requested changes. */
export async function followUpLocked(
  w: Write,
  row: JobRow,
  text: string,
  by: Actor,
  automatic: boolean,
): Promise<void> {
  requireShift(row);
  requireStep(jobMachine, row.state, "followUp");
  const [current] = await w.tx.select().from(change).where(eq(change.jobId, row.id)).for("update");
  if (!changeMachine.allows(current!.state, "push"))
    throw new ShiftError("conflict", "This change is already merged or merging. Start a new job.");
  // The instruction must survive a recovery or retry, which replaces the handoff.
  await addInput(w, row, "message", { text, from: by.name }, by);
  await log(w, row, [{ type: "person_message", data: { text, by: { id: by.id, name: by.name } } }]);
  await moveJob(
    w,
    row,
    "followUp",
    "queued",
    {
      ...runBy(automatic ? null : by),
      nextReason: "follow_up",
      handoff: null,
      recoveries: 0,
      notBefore: null,
      error: null,
      ...(automatic && { followUps: row.followUps + 1 }),
    },
    by,
  );
  await w.audit(by, "job.follow_up", { kind: "job", id: row.id }, { automatic });
}
export const followUpJob = (hub: Hub, principal: Principal, jobId: string, text: string) =>
  steer(hub, principal, jobId, async (w, row, by, target) => {
    await requireStartable(w.tx, target);
    await followUpLocked(w, row, text, by, false);
  });

export const retryJob = (hub: Hub, principal: Principal, jobId: string) =>
  steer(hub, principal, jobId, async (w, row, by, target) => {
    requireShift(row);
    await requireStartable(w.tx, target);
    await moveJob(
      w,
      row,
      "retry",
      "queued",
      {
        ...runBy(by),
        nextReason: "retry",
        handoff: row.error,
        recoveries: 0,
        notBefore: null,
        error: null,
      },
      by,
    );
    await w.audit(by, "job.retry", { kind: "job", id: row.id });
  });

export function answerRequest(
  hub: Hub,
  principal: Principal,
  requestId: string,
  raw: z.input<typeof answerInput>,
): Promise<void> {
  const input = answerInput.parse(raw);
  return write(hub, principal.organizationId, async (w) => {
    const now = await refresh(w.tx, principal);
    const [found] = await w.tx
      .select({ jobId: jobRequest.jobId })
      .from(jobRequest)
      .where(
        and(eq(jobRequest.id, requestId), eq(jobRequest.organizationId, principal.organizationId)),
      );
    if (!found) throw notFound("request");
    const row = await lockJob(w.tx, principal.organizationId, found.jobId);
    await requireProject(w.tx, now, row.projectId, "answerRequest").catch((error) => {
      throw error instanceof ShiftError && error.kind === "not_found" ? notFound("request") : error;
    });
    await answerLocked(w, row, requestId, input, actor(now));
  });
}

/** Both the console and an authenticated Lictory answer serialize on the same job. */
export async function answerLocked(
  w: Write,
  row: JobRow,
  requestId: string,
  input: z.output<typeof answerInput>,
  by: Actor,
): Promise<void> {
  const [request] = await w.tx
    .select()
    .from(jobRequest)
    .where(
      and(
        eq(jobRequest.id, requestId),
        eq(jobRequest.jobId, row.id),
        eq(jobRequest.organizationId, w.organizationId),
      ),
    )
    .for("update");
  if (!request) throw notFound("request");
  requireStep(requestMachine, request.state, "answer");
  await requireOwnCredential(w.tx, row, by);
  if ((request.kind === "permission") !== (input.decision !== "answer"))
    throw new ShiftError(
      "invalid",
      request.kind === "permission" ? "Approve or deny this request." : "Answer this question.",
    );
  if (input.optionId !== null && !request.options.some((o) => o.id === input.optionId))
    throw new ShiftError("invalid", "This option is not one of the choices.");
  if (input.decision === "answer" && input.optionId === null && !input.text?.trim())
    throw new ShiftError("invalid", "Choose an option or write an answer.");
  await w.tx
    .update(jobRequest)
    .set({
      state: "answered",
      answer: input,
      answeredBy: by.kind === "person" ? by.id : null,
      answeredAt: sql`now()`,
    })
    .where(
      and(
        eq(jobRequest.id, requestId),
        eq(jobRequest.jobId, row.id),
        eq(jobRequest.organizationId, w.organizationId),
      ),
    );
  await addInput(w, row, "answer", { requestId: request.externalId, ...input }, by);
  await log(w, row, [
    {
      type: "request_answered",
      data: { requestId, title: request.title, ...input, by: { id: by.id, name: by.name } },
    },
  ]);
  await w.audit(
    by,
    "request.answer",
    { kind: "request", id: requestId, name: request.title },
    { jobId: row.id, decision: input.decision },
  );
  await w.notify("request", requestId, row.projectId);
  const [open] = await w.tx
    .select({ n: count() })
    .from(jobRequest)
    .where(
      and(
        eq(jobRequest.organizationId, w.organizationId),
        eq(jobRequest.jobId, row.id),
        eq(jobRequest.state, "open"),
      ),
    );
  if (!open!.n && jobMachine.allows(row.state, "proceed")) {
    await w.tx
      .update(attempt)
      .set({ state: "running" })
      .where(
        and(
          eq(attempt.organizationId, w.organizationId),
          eq(attempt.jobId, row.id),
          eq(attempt.state, "waiting"),
        ),
      );
    await moveJob(w, row, "proceed", "running", {}, by);
  } else await w.notify("job", row.id, row.projectId);
}

/** People's messages to a job, oldest first, after a sequence. */
export async function messagesAfter(
  tx: Executor,
  jobId: string,
  after: number,
): Promise<{ seq: number; text: string; from: string; workspaceAttempt?: string }[]> {
  const rows = await tx
    .select({ seq: jobInput.seq, data: jobInput.data })
    .from(jobInput)
    .where(and(eq(jobInput.jobId, jobId), eq(jobInput.kind, "message"), gt(jobInput.seq, after)))
    .orderBy(asc(jobInput.seq));
  return rows.map((r) => ({ seq: r.seq, ...(r.data as { text: string; from: string }) }));
}

export const defaultPool = (organizationId: string) =>
  and(eq(pool.organizationId, organizationId), eq(pool.isDefault, true));
export const activeProjects = (organizationId: string) =>
  and(
    eq(project.organizationId, organizationId),
    isNull(project.archivedAt),
    isNull(project.pausedAt),
  );
