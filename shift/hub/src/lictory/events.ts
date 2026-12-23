import { jobMachine, requestMachine } from "@lictory/shift-contracts";
import { and, eq, gt, lte, sql } from "drizzle-orm";
import type { z } from "zod";
import type { Executor } from "../db/client.ts";
import { jobEvent, jobInput, jobRequest, lictorySession as session } from "../db/schema.ts";
import type { Actor, Write } from "../domain/core.ts";
import {
  addInput,
  addMessage,
  answerLocked,
  cancelLocked,
  lockJob,
  log,
  moveJob,
  saveJob,
  wakeParked,
  type JobRow,
} from "../domain/jobs.ts";
import { RunnerError, type inbox } from "./protocol.ts";
import { lictoryActor, same, type Session } from "./sessions.ts";

type Entry = typeof jobEvent.$inferSelect;
type Request = typeof jobRequest.$inferSelect;
const clip = (v: unknown, n = 1000) => (typeof v === "string" ? v.slice(0, n) : "");
const isOpen = (r: Request) => requestMachine.allows(r.state, "answer");
const status = (phase: string, message?: string) => ({
  type: "status",
  data: { phase, ...(message && { message: clip(message) }) },
});

/** Lictory shows a command as one. Everything else it shows as the text it gets. */
const tools: Record<string, string> = { "file-read": "Read", "file-change": "Edit" };
function asked(r: Request, action: string | null) {
  const { kind, request } = (r.action ?? {}) as { kind?: unknown; request?: unknown };
  if (typeof kind !== "string" || typeof request !== "string" || Object.keys(r.action!).length > 2)
    return { tool: r.title, input: action };
  return kind === "command"
    ? { tool: "Command", input: { command: request } }
    : { tool: tools[kind] ?? r.title, input: request };
}

// Lictory bounds arbitrary JSON at depth six. Send the action as an exact string,
// never a silently shortened command that could authorize a different operation.
function approval(r: Request, requestId = r.id) {
  const action = r.action == null ? null : JSON.stringify(r.action);
  if (
    r.kind === "permission" &&
    (!action ||
      action.length > 12000 ||
      action.includes("more characters)") ||
      action.includes('"…"'))
  )
    return null;
  const data = {
    requestId,
    title: r.title.slice(0, 300),
    reason: clip(r.detail, 2000),
    ...(r.kind === "permission" ? asked(r, action) : { input: r.options }),
  };
  return Buffer.byteLength(JSON.stringify(data)) <= 16384
    ? { type: "approval_request", data }
    : null;
}

const closed = (requestId: string, outcome: "answered" | "withdrawn", by?: string) => ({
  type: "status",
  data: { phase: "request_closed", requestId, outcome, ...(by && { by }) },
});

/**
 * What Lictory reads of an entry. These phases move its session: `awaiting_message`, `held` with
 * its reason, `working` and `request_closed`. Every other one is only told.
 */
function convert(e: Entry, request: Request | undefined, asks: boolean) {
  const d = e.data;
  switch (e.type) {
    case "message":
    case "reasoning":
      // Lictory keeps every message it gets, so it gets each one when it is whole.
      if (d.partial) return status("writing");
      return { type: e.type, data: { text: d.text } };
    case "error":
      // What passes by itself is no failure. If it ends the attempt, `held` says why.
      return d.retryable ? status("retrying", clip(d.message)) : { type: e.type, data: d };
    case "tool":
      return d.status === "running"
        ? { type: "tool_call", data: { callId: d.itemId, name: d.name, input: d.input } }
        : {
            type: "tool_result",
            data: {
              callId: d.itemId,
              output: clip(d.output, 8000),
              isError: d.status === "failed",
            },
          };
    case "command":
      // There a command is one that ran.
      if (d.status === "running") return status("command");
      return {
        type: "command",
        data: {
          callId: d.itemId,
          command: clip(d.command, 4000),
          output: clip(d.output, 8000),
          exitCode: d.exitCode,
        },
      };
    case "file_change":
      return {
        type: "file_change",
        data: {
          changes: (d.files as unknown[]).slice(0, 200),
          ...(typeof d.diff === "string" && { diff: d.diff }),
        },
      };
    case "request":
      return (request && isOpen(request) && approval(request)) || status("request");
    case "undelivered":
      // The agent did not get the answer. Lictory closed that request, so it is asked as a new one.
      return (
        (request && isOpen(request) && approval(request, `${request.id}~${e.seq}`)) ||
        status("undelivered", clip(d.message))
      );
    case "request_withdrawn":
      return request ? closed(request.id, "withdrawn") : status("request");
    case "request_answered":
      // Lictory wrote down its own people's answers. This one the agent had before, or Shift gave.
      return closed(String(d.requestId), "answered", clip((d.by as { name?: string })?.name, 200));
    case "status":
      if (d.phase !== "idle") return status(clip(d.phase, 80), clip(d.message));
      // A turn that is complete ends the session, unless Lictory still waits for a person.
      return d.done === undefined || asks
        ? status("awaiting_message", clip(d.message))
        : status("turn_ended");
    case "person_message":
      return status("steering");
    case "state":
      if (d.to === "running") return status("working");
      if (d.step === "requeue" && d.reason)
        return {
          type: "status",
          data: {
            phase: "held",
            message: clip(d.reason, 400),
            ...(typeof d.until === "string" && { until: d.until }),
          },
        };
      // The request it waits for says so itself.
      return status(clip(d.to, 80), d.to === "waiting" ? "" : clip(d.reason));
    case "lost":
      return status("recovery", "The machine was lost.");
    case "plan":
      return d.partial ? status("writing") : status("plan", clip(d.text));
    case "subagent":
      return status("subagent", clip(d.title));
    default:
      return status(e.type);
  }
}

/** The request an entry is about, as it is now. */
async function requestOf(tx: Executor, row: JobRow, e: Entry): Promise<Request | undefined> {
  const mine = and(eq(jobRequest.organizationId, row.organizationId), eq(jobRequest.jobId, row.id));
  let externalId = String(e.data.requestId);
  if (e.type === "undelivered") {
    const [input] = await tx
      .select({ data: jobInput.data })
      .from(jobInput)
      .where(
        and(
          eq(jobInput.organizationId, row.organizationId),
          eq(jobInput.jobId, row.id),
          eq(jobInput.kind, "answer"),
          eq(jobInput.seq, Number(e.data.input)),
        ),
      );
    if (!input) return undefined;
    externalId = String(input.data.requestId);
  } else if (e.type !== "request" && e.type !== "request_withdrawn") return undefined;
  const [request] = await tx
    .select()
    .from(jobRequest)
    .where(
      and(mine, eq(jobRequest.generation, e.generation), eq(jobRequest.externalId, externalId)),
    );
  return request;
}

const pending = (w: Write, row: JobRow) =>
  w.tx
    .select()
    .from(jobRequest)
    .where(
      and(
        eq(jobRequest.organizationId, w.organizationId),
        eq(jobRequest.jobId, row.id),
        eq(jobRequest.state, "open"),
      ),
    );

/** Refuses what Lictory could show only shortened: no one can allow an action they do not see. */
export async function refuseUnreadable(w: Write, row: JobRow): Promise<void> {
  for (const request of await pending(w, row))
    if (!approval(request))
      row = await answerLocked(
        w,
        row,
        request.id,
        {
          decision: request.kind === "permission" ? "deny" : "answer",
          optionId: null,
          text: "This is too long for a person to review. Split it into smaller steps.",
        },
        { kind: "system", id: "shift", name: "Shift" },
      );
}

// Every Shift entry occupies exactly one v1 sequence number. No second spool is
// necessary, even for an acknowledgement lost during a worker handover.
export async function batch(tx: Executor, s: Session, row: JobRow, asks: boolean) {
  const entries = await tx
    .select()
    .from(jobEvent)
    .where(
      and(
        eq(jobEvent.organizationId, s.organizationId),
        eq(jobEvent.jobId, row.id),
        gt(jobEvent.seq, s.eventBase + s.acked),
        lte(jobEvent.seq, row.lastEventSeq),
      ),
    )
    .orderBy(jobEvent.seq)
    .limit(200);
  const events = [];
  let bytes = 2;
  for (const entry of entries) {
    let payload = convert(entry, await requestOf(tx, row, entry), asks);
    if (Buffer.byteLength(JSON.stringify(payload.data)) > 16384)
      payload = status("truncated", `Too large to show here: ${entry.type}.`);
    const event = { seq: entry.seq - s.eventBase, at: entry.at.toISOString(), ...payload };
    bytes += 1 + Buffer.byteLength(JSON.stringify(event));
    if (bytes > 512 * 1024) break;
    events.push(event);
  }
  return events;
}

type Input = z.output<typeof inbox>["inputs"][number];

/** A question the agent asked through Lictory's tools is over for it. The answer is its next message. */
function answered(d: Input["data"]) {
  const by = clip(d.byName, 200) || "A person";
  const title = clip(d.title, 400);
  const note = clip(d.note, 20_000);
  return d.decision === "answer"
    ? `${by} answered your question “${title}”: ${note}`
    : `${by} declined to answer “${title}”${note ? `: ${note}` : "."}`;
}

async function hear(w: Write, row: JobRow, text: string, by: Actor): Promise<JobRow> {
  const held = (await pending(w, row).limit(1)).length > 0;
  await addMessage(w, row, text, by, held);
  if (held) return row;
  if (row.parkedAt) return wakeParked(w, row, "answer", by);
  // It had just ended, and Lictory did not know yet.
  if (jobMachine.allows(row.state, "followUp"))
    return moveJob(
      w,
      row,
      "followUp",
      "queued",
      { nextReason: "follow_up", handoff: null, recoveries: 0, notBefore: null, error: null },
      by,
    );
  // Only publishing was left. Now the agent has something to do.
  if (row.nextReason === "publish" && jobMachine.allows(row.state, "hold"))
    return saveJob(w, row, { nextReason: "answer" });
  return row;
}

async function answer(w: Write, row: JobRow, d: Input["data"], by: Actor): Promise<JobRow> {
  const id = clip(d.requestId, 300);
  if (id.startsWith("question:")) return hear(w, row, answered(d), by);
  const [r] = await w.tx
    .select()
    .from(jobRequest)
    .where(
      and(
        eq(jobRequest.organizationId, w.organizationId),
        eq(jobRequest.jobId, row.id),
        eq(jobRequest.id, id.replace(/~\d+$/, "")),
      ),
    );
  // The agent had stopped waiting for it when the person answered. Lictory hears that it is closed.
  if (!r || !isOpen(r)) return row;
  const text = clip(d.note, 20_000).trim() || null;
  const yes = d.decision !== "deny";
  const input =
    r.kind === "permission"
      ? { decision: yes ? ("approve" as const) : ("deny" as const), optionId: null, text }
      : {
          decision: "answer" as const,
          optionId: null,
          text: yes ? (text ?? "Yes.") : ["Declined.", text].filter(Boolean).join(" "),
        };
  return answerLocked(w, row, r.id, input, by);
}

export async function applyInputs(w: Write, s: Session, inputs: Input[]) {
  if (!inputs.length || !s.jobId) return;
  let row = await lockJob(w.tx, w.organizationId, s.jobId);
  let cursor = s.inputCursor;
  const who = (name: unknown) => lictoryActor(s.connectionId, clip(name, 100) || undefined);
  for (const { seq, kind, data } of inputs.toSorted((a, b) => a.seq - b.seq)) {
    if (seq <= cursor) continue;
    if (seq !== cursor + 1) throw new RunnerError("answer");
    cursor = seq;
    if (!jobMachine.allows(row.state, "message") && !jobMachine.allows(row.state, "followUp")) {
      await log(w, row, [
        {
          type: "error",
          data: {
            message: "The job had ended before this arrived. Retry the session and send it again.",
            retryable: false,
          },
        },
      ]);
      continue;
    }
    if (kind === "cancel" && jobMachine.allows(row.state, "cancel"))
      await cancelLocked(w, row, who(null), "Canceled in Lictory.");
    if (kind === "message") {
      const text = clip(data.text, 50_000);
      if (text.trim()) row = await hear(w, row, text, who(data.authorName));
    }
    // A parked job has nothing to interrupt.
    if (kind === "interrupt" && !row.parkedAt && jobMachine.allows(row.state, "interrupt"))
      await addInput(w, row, "interrupt", {}, who(data.authorName));
    if (kind === "approval_answer") row = await answer(w, row, data, who(data.byName));
    row = await lockJob(w.tx, w.organizationId, row.id);
  }
  const saved = await w.tx
    .update(session)
    .set({ inputCursor: cursor })
    .where(
      and(
        same(s),
        eq(session.inputCursor, s.inputCursor),
        sql`${session.expiresAt}>clock_timestamp()`,
      ),
    )
    .returning({ id: session.jobId });
  if (!saved.length) throw new RunnerError("lease_lost");
  await w.notify("job", row.id, row.projectId);
}
