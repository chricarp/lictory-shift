import {
  changeMachine,
  jobMachine,
  liveAttemptStates,
  requestMachine,
  type Cause,
  type JobEventType,
  type JobSourceKind,
} from "@lictory/shift-contracts";
import { answerInput, retryInput, startJobInput } from "@lictory/shift-contracts/api";
import { fileLink } from "@lictory/shift-contracts/files";
import { decidesOnce } from "@lictory/shift-contracts/requests";
import { and, asc, eq, gt, inArray, not, sql } from "drizzle-orm";
import type { z } from "zod";
import type { Executor, Transaction } from "../db/client.ts";
import {
  attempt,
  change,
  job,
  jobEvent,
  jobInput,
  messageReceipt,
  jobRequest,
  modelConnection,
  agent,
  project,
  projectMember,
} from "../db/schema.ts";
import {
  actor,
  loadPerson,
  projectCapabilitiesOf,
  refresh,
  requireProject,
  type Principal,
  type ProjectRow,
} from "./access.ts";
import { endProbe } from "./breaker.ts";
import {
  hash,
  newId,
  notFound,
  requireStep,
  ShiftError,
  write,
  type Actor,
  type Hub,
  type Write,
  own,
} from "./core.ts";
import { availability } from "./eligibility.ts";
import { keepFile } from "./keep-file.ts";
import { requireOwnCredential } from "./model-access.ts";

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
    .where(own(job, w.organizationId, row.id))
    .returning();
  await w.notify("job", row.id, row.projectId, [row.state, saved!.state]);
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
    .where(own(job, w.organizationId, row.id))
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
  const saved = await saveJob(w, row, {
    state,
    reason: set.wait?.text ?? null,
    wait: null,
    cause: null,
    parkedAt: null,
    stopped: false,
    endedAt: ended,
    runNext: false,
    ...set,
  });
  await log(w, saved, [
    {
      type: "state",
      data: {
        from: row.state,
        to: state,
        step,
        ...(saved.reason && { reason: saved.reason }),
        ...(saved.wait?.until && { until: saved.wait.until }),
        ...(by && { by: { id: by.id, name: by.name } }),
      },
    },
  ]);
  if (state === "queued") await w.notify("work", row.id, row.projectId);
  return saved;
}

const branchName = /^(?!-)(?!.*(?:\.\.|@\{|\/\/|\.lock(?:\/|$)))[A-Za-z0-9._/-]{1,200}(?<![./])$/;
export const isBranch = (name: string) => branchName.test(name);
const slug = (title: string) =>
  title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
export const jobName = (key: string, number: number) => `${key}-${number}`;

function requireBranches(target: ProjectRow, baseBranch: string, branch: string): void {
  if (!isBranch(baseBranch) || !isBranch(branch))
    throw new ShiftError("invalid", "This branch name is not valid.");
  if (branch === target.defaultBranch || branch === baseBranch)
    throw new ShiftError("invalid", "A job cannot work directly on its base branch.");
}
/** Refuses an agent this work can never run with. */
export async function requireAgent(
  w: Write,
  target: ProjectRow,
  agentId: string,
  by: Pick<JobRow, "sourceKind" | "requestedBy" | "runBy" | "requestedByToken">,
) {
  const [chosen] = await w.tx
    .select({ agent, connection: modelConnection })
    .from(agent)
    .leftJoin(modelConnection, own(modelConnection, agent.organizationId, agent.connectionId))
    .where(and(eq(agent.id, agentId), eq(agent.organizationId, w.organizationId)));
  if (!chosen) throw notFound("agent");
  const { problem } = (await availability(w.tx, w.organizationId, [target.id]))(target, chosen, by);
  if (problem) throw new ShiftError("invalid", problem);
  return chosen;
}

/** Why the person who started a job may no longer have it run, or null. */
export async function requesterProblem(
  tx: Transaction,
  row: JobRow,
  visibility: "organization" | "private",
): Promise<string | null> {
  if (row.authority === "lictory" || !row.requestedBy) return null;
  const person = await loadPerson(tx, row.organizationId, row.requestedBy);
  const [added] = await tx
    .select({ role: projectMember.role })
    .from(projectMember)
    .innerJoin(project, own(project, row.organizationId, projectMember.projectId))
    .where(
      and(eq(projectMember.projectId, row.projectId), eq(projectMember.userId, row.requestedBy)),
    );
  const allowed =
    person &&
    projectCapabilitiesOf(person, row.projectId, {
      visibility,
      memberRole: added?.role ?? null,
    }).includes("startJob");
  return allowed
    ? null
    : "Whoever started this job can no longer start work here. Resume it to take it over.";
}

export type NewJob = {
  title: string;
  /** False: nobody gave it this title, and the agent may give a better one. */
  named?: boolean;
  task: string;
  agentId: string | null;
  baseBranch: string | null;
  interactive: boolean;
  authority?: JobRow["authority"];
  source: { kind: JobSourceKind; key: string | null; url?: string | null; label?: string | null };
  /** The accountable person. Null only for a service account's own work. */
  requestedBy: string | null;
  requestedByToken?: string | null;
  requester?: JobRow["requester"];
  /** An existing branch to work on, for work another system names itself. */
  branch?: string;
  readOnly?: boolean;
  /** Start at this commit of the base branch instead of its newest. */
  baseSha?: string;
  sourceHash?: string;
  /** A change that is on the code host already. */
  change?: Partial<typeof change.$inferInsert>;
};
/** The first words of a task, until its job has a name. */
const titleFrom = (task: string) => {
  const lines = task.split("\n").map((line) => line.replace(/^[#>*\-\s]+/, "").trim());
  const line = lines.find(Boolean) ?? "Job";
  return line.length > 80 ? `${line.slice(0, 79).replace(/\s+\S*$/, "")}…` : line;
};
/** What a job on a pull request takes from it. */
export type OnPull = Pick<
  Required<NewJob>,
  "title" | "task" | "baseBranch" | "branch" | "source" | "change"
> & {
  /** In the same step, once the job exists. */
  begin(w: Write, row: JobRow): Promise<void>;
};

/** Its lock makes the number, the deduplication and the policy check one step. */
async function lockProject(w: Write, id: string): Promise<ProjectRow> {
  const [target] = await w.tx
    .select()
    .from(project)
    .where(and(eq(project.id, id), eq(project.organizationId, w.organizationId)))
    .for("no key update");
  if (!target) throw notFound("project");
  return target;
}
/** Creates a job, or returns the one this source already started. Authorization is the caller's. */
export async function createJob(
  w: Write,
  projectRow: Pick<ProjectRow, "id">,
  input: NewJob,
  by: Actor,
): Promise<{ job: JobRow; created: boolean }> {
  const target = await lockProject(w, projectRow.id);
  if (input.source.key !== null) {
    const [existing] = await w.tx
      .select()
      .from(job)
      .where(
        and(
          eq(job.organizationId, w.organizationId),
          eq(job.projectId, target.id),
          eq(job.sourceKind, input.source.kind),
          eq(job.sourceKey, input.source.key),
        ),
      );
    if (existing) {
      if (input.sourceHash && existing.sourceHash !== input.sourceHash) throw keyConflict();
      return { job: existing, created: false };
    }
  }
  if (target.archivedAt)
    throw new ShiftError("conflict", "This project is archived. Restore it to start work.");
  const authority = input.authority ?? "shift";
  // A review is of a change that was open here before the project was handed over.
  if (target.lictoryConnectionId && authority !== "lictory" && input.source.kind !== "review")
    throw new ShiftError("conflict", "Lictory decides about this project's work. Start it there.");

  const agentId = input.agentId ?? target.defaultAgentId;
  if (!agentId) throw new ShiftError("invalid", "Choose an agent, or set the project's own.");
  await requireAgent(w, target, agentId, {
    sourceKind: input.source.kind,
    requestedBy: input.requestedBy,
    runBy: input.requestedBy,
    requestedByToken: input.requestedByToken ?? null,
  });

  const baseBranch = input.baseBranch ?? target.defaultBranch;
  const number = target.nextJobNumber;
  // A restore can issue the same project number and title twice.
  const id = newId("job");
  const branch =
    input.branch ??
    [`shift/${target.key.toLowerCase()}-${number}`, slug(input.title), id.slice(-12)]
      .filter(Boolean)
      .join("-");
  requireBranches(target, baseBranch, branch);
  await w.tx
    .update(project)
    .set({ nextJobNumber: number + 1 })
    .where(own(project, w.organizationId, target.id));

  const [row] = await w.tx
    .insert(job)
    .values({
      id,
      organizationId: w.organizationId,
      projectId: target.id,
      number,
      title: input.title,
      named: input.named ?? true,
      task: input.task,
      interactive: input.interactive,
      authority,
      readOnly: input.readOnly ?? false,
      sourceKind: input.source.kind,
      sourceKey: input.source.key,
      sourceHash: input.sourceHash,
      sourceUrl: input.source.url ?? null,
      sourceLabel: input.source.label ?? null,
      requestedBy: input.requestedBy,
      runBy: input.requestedBy,
      requestedByToken: input.requestedByToken ?? null,
      requester: input.requester ?? null,
      agentId,
      baseBranch,
      baseSha: input.baseSha,
      branch,
    })
    .returning();
  await w.tx.insert(change).values({
    ...input.change,
    jobId: id,
    organizationId: w.organizationId,
    projectId: target.id,
    branch,
  });
  await log(w, row!, [
    { type: "created", data: { by: { id: by.id, name: by.name }, source: input.source.kind } },
  ]);
  await w.audit(
    by,
    "job.start",
    { kind: "job", id, name: jobName(target.key, number) },
    {
      projectId: target.id,
      source: input.source.kind,
      agentId,
      authority,
      ...(input.requester && { requester: input.requester.id }),
    },
  );
  await w.notify("job", id, target.id, ["queued"]);
  await w.notify("work", id, target.id);
  return { job: row!, created: true };
}

const keyConflict = () =>
  new ShiftError("conflict", "This idempotency key was used with different input. Use a new key.");
/** Services share their keys, so that a new token does not repeat what the old one did. */
const keyOwner = (by: Actor) => (by.kind === "service" ? "service" : by.id);
export function checkKey(key?: string) {
  if (key !== undefined && (!key.trim() || key.length > 200))
    throw new ShiftError("invalid", "Use an idempotency key of 1 to 200 characters.");
  return key;
}

export async function startJob(
  hub: Hub,
  principal: Principal,
  raw: z.input<typeof startJobInput>,
  idempotencyKey?: string,
  pull?: {
    /** A replay or a finished repair on this pull request. */
    find(db: Executor): Promise<JobRow | null>;
    /** Reads the pull request on its host. */
    read(): Promise<OnPull>;
  },
): Promise<{ job: JobRow; created: boolean }> {
  checkKey(idempotencyKey);
  const { files = [], ...input } = startJobInput.parse(raw);
  if (!pull && !input.task) throw new ShiftError("invalid", "Give the job a task.");
  const key = idempotencyKey && `${keyOwner(actor(principal))}:${idempotencyKey}`;
  const hashed = JSON.stringify(files.length ? { ...input, files } : input);
  // A pull request is its own key, so there the caller's goes into the hash.
  const sourceHash = key && hash(pull ? key + hashed : hashed);
  const receipt = idempotencyKey && "pull:" + hash(idempotencyKey);
  const existingPull = async (db: Executor) => {
    const row = await pull?.find(db);
    if (!row) return null;
    const replay =
      sourceHash &&
      (row.sourceHash === sourceHash ||
        (await seenReceipt(db, row, actor(principal), hashed, receipt!)));
    if (!replay && jobMachine.allows(row.state, "cancel"))
      throw new ShiftError(
        "conflict",
        `${jobName((await requireProject(db, principal, input.projectId, "startJob")).key, row.number)} already works on pull request #${input.pull}. Send it a message.`,
      );
    return { row, replay };
  };
  const prior = await existingPull(hub.db);
  if (prior?.replay) return { job: prior.row, created: false };
  const on = await pull?.read();
  return write(hub, principal.organizationId, async (w) => {
    const now = await refresh(w.tx, principal);
    const target = await requireProject(w.tx, now, input.projectId, "startJob");
    const by = actor(now);
    const kind = now.kind === "person" && !now.token ? "person" : "api";
    const shared: NewJob = {
      ...input,
      title: input.title || titleFrom(input.task),
      named: !!pull || !!input.title,
      ...(sourceHash && { sourceHash }),
      source: { kind, key: key ?? null },
      ...on,
      requestedBy: now.kind === "person" ? now.userId : null,
      requestedByToken: now.token?.id ?? null,
    };
    if (pull) {
      await lockProject(w, target.id);
      const existing = await existingPull(w.tx);
      if (existing) {
        const row = await lockJob(w.tx, w.organizationId, existing.row.id);
        if (existing.replay) return { job: row, created: false };
        await requireProject(w.tx, now, target.id, "steerJob");
        await repeated(w, row, by, hashed, receipt);
        requireStartable(target);
        if (
          files.length ||
          (input.agentId && input.agentId !== row.agentId) ||
          row.branch !== on!.branch
        )
          throw new ShiftError(
            "conflict",
            "Send the existing job a message or retry it with its agent and branch.",
          );
        await requireOwnCredential(w.tx, row, by);
        const taken = await takeOver(w, row, target, by);
        const current = await saveJob(w, row, {
          ...taken,
          baseBranch: on!.baseBranch!,
          baseSha: null,
          followUps: 0,
        });
        await on!.begin(w, current);
        const text = input.task || input.title || "Repair the current pull request.";
        if (jobMachine.allows(row.state, "followUp"))
          await followUpLocked(w, current, text, by, false);
        else {
          await addMessage(w, current, text, by);
          await retryLocked(w, current, by, {});
        }
        return { job: await lockJob(w.tx, w.organizationId, row.id), created: false };
      }
    }
    const started = await createJob(w, target, shared, by);
    if (started.created && on) {
      await repeated(w, started.job, by, hashed, receipt);
      await on.begin(w, started.job);
    }
    if (!started.created || !files.length) return started;
    // In the same step: a machine that takes the job finds them.
    const links: string[] = [];
    for (const { name, content } of files) {
      const kept = await keepFile(hub, w, started.job.id, name, Buffer.from(content, "base64"));
      links.push(fileLink(started.job.id, kept));
    }
    const task = `${shared.task}\n\n${links.join("\n")}`;
    await w.tx
      .update(job)
      .set({ task })
      .where(own(job, w.organizationId, started.job.id));
    return { job: { ...started.job, task }, created: true };
  });
}

/** A token acts for a person, but is not that person asking. */
const runBy = (by: Actor | null) => ({
  runBy: by?.kind === "person" && !by.tokenId ? by.id : null,
});

/** One place to answer and steer. What people say to an agent of Lictory's they say there. */
export function requireOurs(row: Pick<JobRow, "authority">): void {
  if (row.authority !== "shift")
    throw new ShiftError("conflict", "Lictory decides about this job. Answer and steer it there.");
}

/** Runs a person's act on a job they may steer, with the job locked. */
export function steer<T>(
  hub: Hub,
  principal: Principal,
  jobId: string,
  run: (w: Write, row: JobRow, by: Actor, project: ProjectRow, now: Principal) => Promise<T>,
): Promise<T> {
  return write(hub, principal.organizationId, async (w) => {
    const now = await refresh(w.tx, principal);
    const row = await lockJob(w.tx, principal.organizationId, jobId);
    const target = await requireProject(w.tx, now, row.projectId, "steerJob").catch((error) => {
      throw error instanceof ShiftError && error.kind === "not_found" ? notFound("job") : error;
    });
    requireOurs(row);
    return run(w, row, actor(now), target, now);
  });
}

type InputKind = (typeof jobInput.$inferSelect)["kind"];
export async function addInput(
  w: Write,
  row: JobRow,
  kind: InputKind,
  data: Record<string, unknown>,
  by: Actor,
): Promise<number> {
  const [next] = await w.tx
    .update(job)
    .set({ lastInputSeq: sql`${job.lastInputSeq} + 1` })
    .where(own(job, w.organizationId, row.id))
    .returning({ seq: job.lastInputSeq });
  await w.tx.insert(jobInput).values({
    jobId: row.id,
    organizationId: row.organizationId,
    seq: next!.seq,
    kind,
    data,
    userId: by.kind === "person" ? by.id : null,
  });
  // The text expires. Who steered a repair still matters to the second-person rule.
  if (row.sourceKind === "pull" && by.kind === "person") {
    const where = and(eq(change.organizationId, w.organizationId), eq(change.jobId, row.id));
    const [c] = await w.tx.select({ pull: change.pull }).from(change).where(where).for("update");
    if (c?.pull && !c.pull.authors.includes(by.id))
      await w.tx
        .update(change)
        .set({ pull: { ...c.pull, authors: [...c.pull.authors, by.id] } })
        .where(where);
  }
  await w.notify("input", row.id);
  return next!.seq;
}

/**
 * What a person says to the agent. The log names its place, so that a lost one can be found again.
 * `held`: the agent waits for an answer, and some agents would drop their question for a message.
 */
export async function addMessage(
  w: Write,
  row: JobRow,
  text: string,
  by: Actor,
  held = false,
): Promise<void> {
  const from = by.name;
  const input = await addInput(w, row, "message", { text, from, ...(held && { held }) }, by);
  await log(w, row, [
    {
      type: "person_message",
      data: { text, ...(held ? { held } : { input }), by: { id: by.id, name: by.name } },
    },
  ]);
}
/** Nothing is asked any more: what people said meanwhile goes to the agent, behind their answer. */
export async function deliverHeld(w: Write, row: JobRow): Promise<boolean> {
  const held = await w.tx
    .select({ seq: jobInput.seq, data: jobInput.data })
    .from(jobInput)
    .where(and(eq(jobInput.organizationId, w.organizationId), eq(jobInput.jobId, row.id), isHeld))
    .orderBy(asc(jobInput.seq));
  if (!held.length || (await openRequests(w, row)).length) return false;
  for (const { seq, data } of held) {
    const [next] = await w.tx
      .update(job)
      .set({ lastInputSeq: sql`${job.lastInputSeq} + 1` })
      .where(own(job, w.organizationId, row.id))
      .returning({ seq: job.lastInputSeq });
    const { held: _, ...rest } = data;
    await w.tx
      .update(jobInput)
      .set({ seq: next!.seq, data: rest })
      .where(
        and(
          eq(jobInput.organizationId, w.organizationId),
          eq(jobInput.jobId, row.id),
          eq(jobInput.seq, seq),
        ),
      );
  }
  await w.notify("input", row.id);
  return true;
}
export const isHeld = sql`${jobInput.data} ? 'held'`;

export const openRequests = (w: Write, row: JobRow) =>
  w.tx
    .select()
    .from(jobRequest)
    .where(
      and(
        eq(jobRequest.organizationId, w.organizationId),
        eq(jobRequest.jobId, row.id),
        eq(jobRequest.state, "open"),
      ),
    )
    .orderBy(asc(jobRequest.createdAt));

/** A person spoke, or nobody has to any more: a parked job goes back to the queue, ahead of new ones. */
export const wakeParked = (w: Write, row: JobRow, nextReason: "answer" | "publish", by?: Actor) =>
  moveJob(w, row, "requeue", "queued", { nextReason, notBefore: null }, by);

// Both endpoints share the receipt. After a lost follow-up response the job may already be running.
async function repeated(w: Write, row: JobRow, by: Actor, text: string, key?: string) {
  if (!checkKey(key)) return false;
  if (await seenReceipt(w.tx, row, by, text, key!)) return true;
  await w.tx.insert(messageReceipt).values(receiptOf(row, by, text, key!));
  return false;
}
function receiptOf(row: JobRow, by: Actor, text: string, key: string) {
  return {
    organizationId: row.organizationId,
    jobId: row.id,
    key: hash(JSON.stringify([keyOwner(by), key])),
    digest: hash(text),
  };
}
async function seenReceipt(db: Executor, row: JobRow, by: Actor, text: string, key: string) {
  const receipt = receiptOf(row, by, text, key);
  const [found] = await db
    .select()
    .from(messageReceipt)
    .where(
      and(
        eq(messageReceipt.organizationId, row.organizationId),
        eq(messageReceipt.jobId, row.id),
        eq(messageReceipt.key, receipt.key),
      ),
    );
  if (found) {
    if (found.digest !== receipt.digest) throw keyConflict();
    return true;
  }
  return false;
}

/**
 * Only a message: what the agent asks stays open, and the message reaches it after the answer.
 * Resolves true while it waits for that.
 */
export const messageJob = (
  hub: Hub,
  principal: Principal,
  jobId: string,
  text: string,
  key?: string,
): Promise<boolean> =>
  steer(hub, principal, jobId, async (w, row, by, target) => {
    const held = (await openRequests(w, row)).length > 0;
    if (await repeated(w, row, by, text, key)) return held;
    if (jobMachine.allows(row.state, "followUp")) {
      requireStartable(target);
      const taken = await takeOver(w, row, target, by);
      const mine = taken.requestedBy ? await saveJob(w, row, taken) : row;
      await followUpLocked(w, mine, text, by, false);
      return false;
    }
    requireStep(jobMachine, row.state, "message");
    await requireOwnCredential(w.tx, row, by);
    await addMessage(w, row, text, by, held);
    if (!held && row.parkedAt) await wakeParked(w, row, "answer", by);
    // Only publishing was left. Now the agent has something to do.
    else if (row.nextReason === "publish" && jobMachine.allows(row.state, "hold"))
      await saveJob(w, row, { nextReason: "answer" });
    else await w.notify("job", row.id, row.projectId);
    return held;
  });

/** Stops the agent where it is. The job then waits for a message, whatever it was started as. */
export const interruptJob = (hub: Hub, principal: Principal, jobId: string) =>
  steer(hub, principal, jobId, async (w, row, by) => {
    requireStep(jobMachine, row.state, "interrupt");
    if (!row.parkedAt) await addInput(w, row, "interrupt", {}, by);
    const said = await expireRequests(w, row);
    if (row.parkedAt && said) await wakeParked(w, row, "answer", by);
    else if (row.parkedAt) await saveJob(w, row, idle);
    await log(w, row, [{ type: "interrupted", data: { by: { id: by.id, name: by.name } } }]);
  });
export const idle = {
  reason: "Waiting for a message.",
  wait: { on: "person", text: "Waiting for a message." },
} as const;

/** Keeps a job open for more messages after its turn, or lets it end by itself again. */
export const keepJobOpen = (hub: Hub, principal: Principal, jobId: string, open: boolean) =>
  steer(hub, principal, jobId, async (w, row, by) => {
    requireStep(jobMachine, row.state, "keepOpen");
    if (row.interactive === open) return;
    const saved = await saveJob(w, row, { interactive: open });
    // Closed while it only waited for a message: nothing is left but to publish.
    if (!open && row.parkedAt && !(await openRequests(w, row)).length)
      await wakeParked(w, saved, "publish", by);
    else await addInput(w, saved, "keep_open", { open }, by);
    await w.audit(by, "job.keep_open", { kind: "job", id: row.id }, { open });
  });

/** Ends a job that waits for a message or is kept open: its work is published. */
export const finishJob = (hub: Hub, principal: Principal, jobId: string) =>
  steer(hub, principal, jobId, async (w, row, by) => {
    requireStep(jobMachine, row.state, "finish");
    const waits = row.state === "waiting" && !(await openRequests(w, row)).length;
    if (!row.interactive && !waits)
      throw new ShiftError("conflict", "This job finishes by itself. Cancel it to stop it.");
    if (row.parkedAt) {
      await expireRequests(w, row);
      await wakeParked(w, await saveJob(w, row, { interactive: false }), "publish", by);
    } else await addInput(w, row, "finish", {}, by);
  });

export const runNext = (hub: Hub, principal: Principal, jobId: string, next: boolean) =>
  steer(hub, principal, jobId, async (w, row, by) => {
    requireStep(jobMachine, row.state, "runNext");
    if (row.runNext === next) return;
    await saveJob(w, row, { runNext: next });
    await w.audit(by, "job.run_next", { kind: "job", id: row.id }, { next });
  });
export const renameJob = (hub: Hub, principal: Principal, jobId: string, title: string) =>
  steer(hub, principal, jobId, async (w, row, by) => {
    if (row.named && row.title === title) return;
    await saveJob(w, row, { title, named: true });
    await w.audit(by, "job.rename", { kind: "job", id: row.id }, { from: row.title, to: title });
  });
export const holdJob = (hub: Hub, principal: Principal, jobId: string) =>
  steer(hub, principal, jobId, async (w, row, by) => {
    await moveJob(w, row, "hold", "held", { reason: `Held by ${by.name}.` }, by);
    await w.audit(by, "job.hold", { kind: "job", id: row.id });
  });

/**
 * Whoever makes a job run again answers for it when the person who started it no longer can.
 * It is said in the log and in the audit log, never done silently.
 */
async function takeOver(
  w: Write,
  row: JobRow,
  target: ProjectRow,
  by: Actor,
): Promise<Pick<Changes, "requestedBy" | "requestedByToken" | "reason">> {
  if (by.kind !== "person" || row.requestedBy === by.id) return {};
  if (!(await requesterProblem(w.tx, row, target.visibility))) return {};
  await w.audit(by, "job.take_over", { kind: "job", id: row.id }, { from: row.requestedBy });
  return {
    requestedBy: by.id,
    requestedByToken: by.tokenId ?? null,
    reason: `${by.name} took this job over.`,
  };
}

/** Shift neither opens people's pull request again nor makes another one for it. */
export async function requireOpenPull(w: Write, row: JobRow): Promise<void> {
  if (row.sourceKind !== "pull") return;
  const [found] = await w.tx
    .select({ state: change.state })
    .from(change)
    .where(and(eq(change.organizationId, w.organizationId), eq(change.jobId, row.id)));
  if (!changeMachine.allows(found!.state, "close"))
    throw new ShiftError(
      "conflict",
      "This pull request is no longer open. Reopen it on the code host first.",
    );
}
export const resumeJob = (hub: Hub, principal: Principal, jobId: string) =>
  steer(hub, principal, jobId, async (w, row, by, target) => {
    requireStartable(target);
    await requireOpenPull(w, row);
    const taken = await takeOver(w, row, target, by);
    await moveJob(
      w,
      row,
      "resume",
      "queued",
      { ...runBy(by), ...taken, recoveries: 0, notBefore: null },
      by,
    );
    await w.audit(by, "job.resume", { kind: "job", id: row.id });
  });

/** Resolves true when somebody had said something meanwhile. */
async function expireRequests(w: Write, row: JobRow): Promise<boolean> {
  const expired = await w.tx
    .update(jobRequest)
    .set({ state: "expired" })
    .where(
      and(
        eq(jobRequest.organizationId, w.organizationId),
        eq(jobRequest.jobId, row.id),
        eq(jobRequest.state, "open"),
      ),
    )
    .returning({ id: jobRequest.id });
  for (const { id } of expired) await w.notify("request", id, row.projectId);
  return expired.length > 0 && deliverHeld(w, row);
}
const liveOf = (w: Write, row: JobRow) =>
  and(
    eq(attempt.organizationId, w.organizationId),
    eq(attempt.jobId, row.id),
    inArray(attempt.state, [...liveAttemptStates]),
  );

/** Whether answers this attempt never got are for the next one. */
export async function carry(
  w: Write,
  row: JobRow,
  { generation, acked }: { generation: number; acked: number },
  carried: boolean,
): Promise<void> {
  if (acked >= row.lastInputSeq) return;
  await w.tx
    .update(jobRequest)
    .set({ carried })
    .where(
      and(
        eq(jobRequest.organizationId, w.organizationId),
        eq(jobRequest.jobId, row.id),
        eq(jobRequest.generation, generation),
        eq(jobRequest.state, "answered"),
        inArray(
          jobRequest.id,
          w.tx
            .select({ id: sql<string>`${jobInput.data}->>'request'` })
            .from(jobInput)
            .where(
              and(
                eq(jobInput.organizationId, w.organizationId),
                eq(jobInput.jobId, row.id),
                eq(jobInput.kind, "answer"),
                gt(jobInput.seq, acked),
              ),
            ),
        ),
      ),
    );
}

/** Ends the live attempt of a locked job. Its node learns at its next request and can change nothing more. */
export async function endAttempt(
  w: Write,
  row: JobRow,
  state: "canceled" | "lost" | "released" | "completed" | "failed",
  error: string | null = null,
  { cause = null, keepRequests = false }: { cause?: Cause | null; keepRequests?: boolean } = {},
): Promise<void> {
  const [ended] = await w.tx
    .update(attempt)
    .set({ state, error, cause, endedAt: sql`now()` })
    .where(liveOf(w, row))
    .returning({
      generation: attempt.generation,
      acked: attempt.inputAcked,
      nodeId: attempt.nodeId,
      plans: attempt.plans,
    });
  // Another job there may wait for the sign-in that this one used.
  if (ended?.nodeId && ended.plans.length) await w.notify("node", ended.nodeId);
  // An answer crossed a machine loss or a park. Only an identical request can consume it.
  if (ended && (state === "lost" || state === "released")) await carry(w, row, ended, true);
  if (!keepRequests) await expireRequests(w, row);
  await endProbe(w.tx, w.organizationId, row.id);
  await w.notify("input", row.id);
}

/**
 * Takes a job away from its agent. The agent stops at once and has no model any more; its node has
 * two minutes to save the work, so nothing a canceled or held job did is gone.
 */
export async function stopAttempt(
  w: Write,
  row: JobRow,
  by: Actor,
  keepRequests = false,
): Promise<void> {
  const [stopping] = await w.tx
    .update(attempt)
    .set({ stopping: true, deadline: sql`clock_timestamp()`, clockStoppedAt: null })
    .where(liveOf(w, row))
    .returning({ id: attempt.id });
  if (stopping) await addInput(w, row, "stop", {}, by);
  if (!keepRequests) await expireRequests(w, row);
}

export async function cancelLocked(
  w: Write,
  row: JobRow,
  by: Actor,
  reason: string | null = null,
): Promise<void> {
  requireStep(jobMachine, row.state, "cancel");
  await stopAttempt(w, row, by);
  await moveJob(w, row, "cancel", "canceled", { reason }, by);
  await w.audit(by, "job.cancel", { kind: "job", id: row.id });
}
export const cancelJob = (hub: Hub, principal: Principal, jobId: string) =>
  steer(hub, principal, jobId, (w, row, by) => cancelLocked(w, row, by));

export function requireStartable(target: Pick<ProjectRow, "archivedAt">): void {
  if (target.archivedAt)
    throw new ShiftError("conflict", "This project is archived. Restore it to start work.");
}
/** Sends a finished agent back to its branch: with a person's words, or with red checks and requested changes. */
export async function followUpLocked(
  w: Write,
  row: JobRow,
  text: string,
  by: Actor,
  automatic: boolean,
): Promise<void> {
  requireOurs(row);
  const step = automatic && jobMachine.allows(row.state, "revive") ? "revive" : "followUp";
  requireStep(jobMachine, row.state, step);
  const [current] = await w.tx
    .select()
    .from(change)
    .where(and(eq(change.organizationId, w.organizationId), eq(change.jobId, row.id)))
    .for("update");
  if (!changeMachine.allows(current!.state, "push"))
    throw new ShiftError("conflict", "This change is already merged or merging. Start a new job.");
  await requireOpenPull(w, row);
  // The instruction must survive a recovery or retry, which replaces the handoff.
  await addMessage(w, row, text, by);
  await moveJob(
    w,
    row,
    step,
    "queued",
    {
      ...runBy(automatic ? null : by),
      nextReason: "follow_up",
      handoff: null,
      recoveries: 0,
      notBefore: null,
      error: null,
      followUps: automatic ? row.followUps + 1 : 0,
    },
    by,
  );
  await w.audit(by, "job.follow_up", { kind: "job", id: row.id }, { automatic });
}
/** Runs a failed or canceled job again from what it saved: with more to go by, another agent or another base branch. */
export const retryJob = (
  hub: Hub,
  principal: Principal,
  jobId: string,
  raw: z.input<typeof retryInput> = {},
  key?: string,
) =>
  steer(hub, principal, jobId, async (w, row, by, target) => {
    const input = retryInput.parse(raw);
    if (await repeated(w, row, by, input.message ?? JSON.stringify(input), key)) return;
    requireOurs(row);
    requireStartable(target);
    requireStep(jobMachine, row.state, "retry");
    await requireOpenPull(w, row);
    const taken = await takeOver(w, row, target, by);
    const agentId = input.agentId ?? row.agentId;
    if (input.agentId)
      await requireAgent(w, target, agentId, {
        sourceKind: row.sourceKind,
        requestedBy: taken.requestedBy ?? row.requestedBy,
        requestedByToken: taken.requestedBy
          ? (taken.requestedByToken ?? null)
          : row.requestedByToken,
        ...runBy(by),
      });
    const { baseBranch } = input;
    if (baseBranch) {
      if (row.sourceKind === "pull")
        throw new ShiftError("invalid", "Change the base branch of the pull request itself.");
      if (row.checkpointSha)
        throw new ShiftError(
          "conflict",
          "This job already has work on its base branch. Start a new job for another one.",
        );
      requireBranches(target, baseBranch, row.branch);
    }
    if (input.message) await addMessage(w, row, input.message, by);
    await retryLocked(
      w,
      row,
      by,
      { ...taken, agentId, ...(baseBranch && { baseBranch, baseSha: null }) },
      input,
    );
  });

async function retryLocked(
  w: Write,
  row: JobRow,
  by: Actor,
  set: Changes,
  input: z.input<typeof retryInput> = {},
) {
  await moveJob(
    w,
    row,
    "retry",
    "queued",
    {
      ...runBy(by),
      ...set,
      nextReason: "retry",
      handoff: row.error,
      recoveries: 0,
      followUps: 0,
      notBefore: null,
      error: null,
    },
    by,
  );
  await w.audit(by, "job.retry", { kind: "job", id: row.id }, input);
}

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
    requireOurs(row);
    await answerLocked(w, row, requestId, input, actor(now));
  });
}

export async function answerLocked(
  w: Write,
  row: JobRow,
  requestId: string,
  input: z.output<typeof answerInput>,
  by: Actor,
): Promise<JobRow> {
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
  if (
    !input.optionIds.every(
      (id) =>
        request.options.some((o) => o.id === id) &&
        (request.kind === "question" || decidesOnce(id)),
    )
  )
    throw new ShiftError("invalid", "This option is not one of the choices.");
  if (input.optionIds.length > 1 && !request.multiple)
    throw new ShiftError("invalid", "Choose one option.");
  if (input.decision === "answer" && !input.optionIds.length && !input.text?.trim())
    throw new ShiftError("invalid", "Choose an option or write an answer.");
  await w.tx
    .update(jobRequest)
    .set({
      state: "answered",
      answer: input,
      answeredBy: by.kind === "person" ? by.id : null,
      answeredName: by.kind === "person" ? null : by.name,
      answeredAt: sql`now()`,
      carried: row.parkedAt !== null,
    })
    .where(
      and(
        eq(jobRequest.id, requestId),
        eq(jobRequest.jobId, row.id),
        eq(jobRequest.organizationId, w.organizationId),
      ),
    );
  await addInput(
    w,
    row,
    "answer",
    { requestId: request.externalId, request: request.id, ...input },
    by,
  );
  await log(w, row, [
    {
      type: "request_answered",
      data: {
        requestId,
        generation: request.generation,
        title: request.title,
        ...input,
        by: { id: by.id, name: by.name },
      },
    },
  ]);
  await w.audit(
    by,
    "request.answer",
    { kind: "request", id: requestId, name: request.title },
    { jobId: row.id, decision: input.decision },
  );
  await w.notify("request", requestId, row.projectId);
  const open = (await openRequests(w, row).limit(1)).length;
  if (!open) await deliverHeld(w, row);
  if (open || !jobMachine.allows(row.state, "proceed")) {
    await w.notify("job", row.id, row.projectId);
    return row;
  }
  if (row.parkedAt) return wakeParked(w, row, "answer", by);
  await w.tx
    .update(attempt)
    .set({ state: "running", ...clockRuns })
    .where(and(liveOf(w, row), eq(attempt.state, "waiting")));
  return moveJob(w, row, "proceed", "running", {}, by);
}
/** The time limit counts work, not waiting. What it stood still is added to the end. */
export const clockRuns = {
  deadline: sql`${attempt.deadline} + (clock_timestamp() - coalesce(${attempt.clockStoppedAt}, clock_timestamp()))`,
  clockStoppedAt: null,
};

/** People's messages to a job, oldest first, after a sequence. */
export async function messagesAfter(
  tx: Executor,
  row: Pick<JobRow, "id" | "organizationId">,
  after: number,
): Promise<{ seq: number; text: string; from: string; workspaceAttempt?: string }[]> {
  const rows = await tx
    .select({ seq: jobInput.seq, data: jobInput.data })
    .from(jobInput)
    .where(
      and(
        eq(jobInput.organizationId, row.organizationId),
        eq(jobInput.jobId, row.id),
        eq(jobInput.kind, "message"),
        not(isHeld),
        gt(jobInput.seq, after),
      ),
    )
    .orderBy(asc(jobInput.seq));
  return rows.map((r) => ({ seq: r.seq, ...(r.data as { text: string; from: string }) }));
}
