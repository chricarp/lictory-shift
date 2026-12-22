import { jobMachine, requestMachine } from "@lictory/shift-contracts";
import { answerInput } from "@lictory/shift-contracts/api";
import { and, eq, gt, lte, sql } from "drizzle-orm";
import type { z } from "zod";
import type { Executor } from "../db/client.ts";
import { jobEvent, jobRequest, lictorySession as session } from "../db/schema.ts";
import { requireStep, type Write } from "../domain/core.ts";
import { addInput, answerLocked, cancelLocked, lockJob, log, type JobRow } from "../domain/jobs.ts";
import { runnerActor } from "./connections.ts";
import { RunnerError, type inbox } from "./protocol.ts";
import { same, type Session } from "./sessions.ts";

type Entry = typeof jobEvent.$inferSelect;
type Request = typeof jobRequest.$inferSelect;
const clip = (v: unknown, n = 1000) => (typeof v === "string" ? v.slice(0, n) : "");
const status = (phase: string, message?: string) => ({
  type: "status",
  data: { phase, message: clip(message) },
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
function approval(r: Request) {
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
    requestId: r.id,
    title: r.title.slice(0, 300),
    reason: clip(r.detail, 2000),
    ...(r.kind === "permission" ? asked(r, action) : { input: r.options }),
  };
  return Buffer.byteLength(JSON.stringify(data)) <= 16384
    ? { type: "approval_request", data }
    : null;
}

function convert(e: Entry, request: Request | undefined, s: Session, requestClosed: boolean) {
  const d = e.data;
  const closeFor = requestClosed ? s.connectionId : undefined;
  switch (e.type) {
    case "message":
    case "reasoning":
      // Lictory keeps every message it gets, so it gets each one when it is whole.
      if (d.partial) return status("writing");
      return { type: e.type, data: { text: d.text } };
    case "error":
      return { type: e.type, data: d };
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
      return (
        (request && requestMachine.allows(request.state, "answer") && approval(request)) ||
        status("request", "Request closed or too large to approve here. Check Shift.")
      );
    case "request_withdrawn":
      return closeFor && request?.state === "expired"
        ? {
            type: "status",
            data: {
              phase: "request_closed",
              requestId: request.id,
              message: "The agent no longer waits for this answer.",
            },
          }
        : status("request", "The agent no longer waits for an answer.");
    case "request_answered": {
      // Lictory wrote down its own people's answers.
      if ((d.by as { id?: string })?.id === s.connectionId) return status("answered");
      const answer = { approve: "approved", deny: "denied" }[String(d.decision)] ?? "answered";
      const message = `${d.title}: ${answer}${d.text ? `. ${String(d.text)}` : ""}`;
      if (closeFor)
        return {
          type: "status",
          data: {
            phase: "request_closed",
            requestId: d.requestId,
            message: clip("Answered in Shift. " + message),
          },
        };
      return status("answered", message);
    }
    case "status":
      return status(d.phase === "idle" ? "awaiting_message" : clip(d.phase, 80), clip(d.message));
    case "person_message":
      return status("steering", clip(d.text));
    case "state":
      // The request it waits for says so itself.
      if (d.to === "waiting") return status("waiting");
      return status(d.to === "running" ? "working" : clip(d.to, 80), clip(d.reason));
    case "lost":
      return status("recovery", "Node lost. Shift will try another available node.");
    case "plan":
      if (d.partial) return status("writing");
      return status("plan", clip(d.text));
    case "subagent":
      return status("subagent", clip(d.title));
    default:
      return status(e.type);
  }
}

// Every Shift entry occupies exactly one v1 sequence number. No second spool is
// necessary, even for an acknowledgement lost during a worker handover.
export async function batch(tx: Executor, s: Session, row: JobRow, requestClosed = false) {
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
    let request: Request | undefined;
    if (entry.type === "request" || entry.type === "request_withdrawn") {
      [request] = await tx
        .select()
        .from(jobRequest)
        .where(
          and(
            eq(jobRequest.organizationId, s.organizationId),
            eq(jobRequest.jobId, row.id),
            eq(jobRequest.generation, entry.generation),
            eq(jobRequest.externalId, String(entry.data.requestId)),
          ),
        );
    }
    let payload = convert(entry, request, s, requestClosed);
    if (Buffer.byteLength(JSON.stringify(payload.data)) > 16384)
      payload = status("truncated", `Large ${entry.type} event. See Shift for details.`);
    const event = { seq: entry.seq - s.eventBase, at: entry.at.toISOString(), ...payload };
    bytes += 1 + Buffer.byteLength(JSON.stringify(event));
    if (bytes > 512 * 1024) break;
    events.push(event);
  }
  return events;
}

type Input = z.output<typeof inbox>["inputs"][number];
async function answer(w: Write, row: JobRow, s: Session, d: Input["data"]) {
  const [r] = await w.tx
    .select()
    .from(jobRequest)
    .where(
      and(
        eq(jobRequest.organizationId, w.organizationId),
        eq(jobRequest.jobId, row.id),
        eq(jobRequest.generation, row.generation),
        eq(jobRequest.id, clip(d.requestId, 200)),
      ),
    );
  const denied = r?.kind === "question" && d.decision === "deny";
  const input = answerInput.safeParse({
    decision: denied ? "answer" : d.decision,
    text: denied ? "Declined. " + clip(d.note) : d.note,
  });
  if (
    !r ||
    !requestMachine.allows(r.state, "answer") ||
    !approval(r) ||
    !input.success ||
    (r.kind === "permission") === (input.data.decision === "answer") ||
    (r.kind === "question" && !input.data.text?.trim())
  ) {
    await log(w, row, [
      {
        type: "error",
        data: {
          message:
            "Lictory answer ignored. This request is closed, changed, or already answered. Check Shift.",
          retryable: false,
        },
      },
    ]);
    return;
  }
  const by = runnerActor(s.connectionId);
  await answerLocked(w, row, r.id, input.data, { ...by, name: "Lictory · " + clip(d.byName, 100) });
}

export async function applyInputs(w: Write, s: Session, inputs: Input[]) {
  if (!inputs.length || !s.jobId) return;
  let row = await lockJob(w.tx, w.organizationId, s.jobId);
  let cursor = s.inputCursor;
  const by = runnerActor(s.connectionId);
  for (const i of inputs.toSorted((a, b) => a.seq - b.seq)) {
    if (i.seq <= cursor) continue;
    if (i.seq !== cursor + 1) throw new RunnerError("invalid");
    cursor = i.seq;
    if (!jobMachine.allows(row.state, "message")) {
      await log(w, row, [
        {
          type: "error",
          data: {
            message: "The job ended before this input arrived. Continue the session in Lictory.",
            retryable: false,
          },
        },
      ]);
      continue;
    }
    switch (i.kind) {
      case "cancel":
        await cancelLocked(w, row, by, "Stopped in Lictory.");
        break;
      case "message": {
        requireStep(jobMachine, row.state, "message");
        const text = clip(i.data.text, 50000);
        const from = clip(i.data.authorName, 120) || by.name;
        await addInput(w, row, "message", { text, from }, by);
        await log(w, row, [{ type: "person_message", data: { text, by: { ...by, name: from } } }]);
        break;
      }
      case "interrupt":
        if (jobMachine.allows(row.state, "interrupt")) {
          requireStep(jobMachine, row.state, "interrupt");
          await addInput(w, row, "interrupt", {}, by);
        }
        break;
      case "approval_answer":
        await answer(w, row, s, i.data);
        row = await lockJob(w.tx, w.organizationId, row.id);
        break;
    }
    if (i.kind === "cancel") break;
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
