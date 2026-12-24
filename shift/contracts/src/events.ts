import { z } from "zod";

// What a job's log holds. Nodes write the first group, the hub writes the second.
export const nodeEventTypes = [
  "message",
  "reasoning",
  "tool",
  "command",
  "file_change",
  "plan",
  "subagent",
  "request",
  "request_withdrawn",
  "error",
  "status",
  "undelivered",
  "checkpoint",
  "checked",
] as const;
export const hubEventTypes = [
  "file",
  "created",
  "assigned",
  "person_message",
  "request_answered",
  "interrupted",
  "state",
  "change",
  "evidence",
  "lost",
] as const;
export type NodeEventType = (typeof nodeEventTypes)[number];
export type JobEventType = NodeEventType | (typeof hubEventTypes)[number];

export const eventLimits = {
  batch: 200,
  batchBytes: 512 * 1024,
  eventBytes: 16 * 1024,
  text: 12_000,
  /** A request goes whole or not at all: a person decides about all of it. */
  requestBytes: 64 * 1024,
} as const;
const text = z.string().max(eventLimits.text * 2);

/** `partial`: the agent still writes it, and the same item follows again with more. */
const growing = z.object({
  itemId: z.string().max(300),
  text,
  partial: z.literal(true).optional(),
});

/**
 * Any event may name in `agent` who it comes from, when that is not the job's own agent: a helper by
 * its agent's name. The id tells two of the same name apart.
 */
export const eventAgent = z.object({ id: z.string().max(300), name: z.string().max(400) });
export type EventAgent = z.infer<typeof eventAgent>;

export const nodeEventData = {
  message: growing,
  reasoning: growing,
  tool: z.object({
    itemId: z.string().max(300),
    name: z.string().max(400),
    input: z.unknown().optional(),
    output: text.optional(),
    status: z.enum(["running", "completed", "failed"]),
  }),
  command: z.object({
    itemId: z.string().max(300),
    command: text,
    output: text.optional(),
    exitCode: z.number().int().nullable().optional(),
    status: z.enum(["running", "completed", "failed"]),
  }),
  file_change: z.object({
    files: z
      .array(
        z.object({
          path: z.string().max(1000),
          kind: z.enum(["add", "modify", "delete", "rename"]),
          /** Absent when the coding tool did not say what it changed. */
          additions: z.number().int().nonnegative().optional(),
          deletions: z.number().int().nonnegative().optional(),
        }),
      )
      .max(500),
    /** `git diff` of the files that fit. */
    diff: text.optional(),
    /** Why nothing changed: the edit did not work. */
    failed: z.string().max(2000).optional(),
  }),
  plan: growing,
  subagent: z.object({
    itemId: z.string().max(300),
    title: z.string().max(400),
    /** The agent it works with, when it is not the job's own. */
    name: z.string().max(80).optional(),
    codingTool: z.string().max(80).optional(),
    status: z.string().max(40),
  }),
  request: z.object({
    requestId: z.string().min(1).max(300),
    kind: z.enum(["permission", "question"]),
    title: z.string().min(1).max(400),
    detail: z.string().optional(),
    action: z.unknown().optional(),
    options: z
      .array(z.object({ id: z.string().max(200), label: z.string().max(400) }))
      .max(20)
      .default([]),
    /** A question that takes several of its options. */
    multiple: z.literal(true).optional(),
  }),
  /** The agent no longer waits for this answer: someone gave it elsewhere, or its turn is over. */
  request_withdrawn: z.object({ requestId: z.string().min(1).max(300) }),
  error: z.object({
    detail: z.string().max(1000).optional(),
    message: z.string().max(4000),
    retryable: z.boolean().default(false),
    /** The agent's own sign-in was refused. No gateway sees that. */
    signInRefused: z.boolean().optional(),
  }),
  status: z.object({
    phase: z.enum(["preparing", "setup", "working", "idle", "saving", "publishing"]),
    message: z.string().max(1000).optional(),
    /** With `idle`: the turn ended in an error. */
    failed: z.boolean().optional(),
    /** With `idle`: the turn is complete, having heard the inputs up to this one. The job waits to be ended. */
    done: z.number().int().nonnegative().optional(),
  }),
  /** The engine refused what a person sent, by its sequence. The hub opens the question again. */
  undelivered: z.object({ input: z.number().int().positive(), message: z.string().max(1000) }),
  checkpoint: z.object({ ref: z.string().max(400), sha: z.string().regex(/^[0-9a-f]{40,64}$/) }),
  /** At the end: the checks after which the files were as they are now, and those after which not. */
  checked: z.object({
    same: z.array(z.string().max(300)).max(500),
    changed: z.array(z.string().max(300)).max(500),
  }),
} satisfies Record<NodeEventType, z.ZodType>;

export const nodeEvent = z.object({
  /** The node's sequence within this attempt: 1, 2, 3, without gaps. */
  seq: z.number().int().positive(),
  type: z.enum(nodeEventTypes),
  at: z.iso.datetime(),
  data: z.record(z.string(), z.unknown()),
});
export type NodeEvent = z.infer<typeof nodeEvent>;

export const usage = z.object({
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative(),
});
export type Usage = z.infer<typeof usage>;

/** PostgreSQL refuses a NUL and half a character. Agents print both, and cutting makes the second. */
export const storable = (text: string) => text.toWellFormed().replaceAll("\0", "\ufffd");

const cut = (value: string, max: number) =>
  storable(
    value.length > max
      ? `${value.slice(0, max)}\n… (${value.length - max} more characters)`
      : value,
  );

/** A request as a person will read it, whole. Null: nobody could decide about it here. */
export function wholeRequest(data: Record<string, unknown>): Record<string, unknown> | null {
  const json = JSON.stringify(data, (_, value: unknown) =>
    typeof value === "string" ? storable(value) : value,
  );
  return new TextEncoder().encode(json).length <= eventLimits.requestBytes
    ? (JSON.parse(json) as Record<string, unknown>)
    : null;
}

/** Bounds every string and the payload as a whole, so one runaway output never bloats the log. */
export function boundEvent(data: Record<string, unknown>): Record<string, unknown> {
  const walk = (value: unknown, max: number, depth: number): unknown => {
    if (typeof value === "string") return cut(value, max);
    if (depth > 6) return "…";
    if (Array.isArray(value)) return value.slice(0, 500).map((v) => walk(v, max, depth + 1));
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value)
          .slice(0, 100)
          .map(([k, v]) => [storable(k.slice(0, 100)), walk(v, max, depth + 1)]),
      );
    return value;
  };
  for (const max of [eventLimits.text, 3000, 600, 80]) {
    const bounded = walk(data, max, 0) as Record<string, unknown>;
    if (JSON.stringify(bounded).length <= eventLimits.eventBytes)
      return max === eventLimits.text ? bounded : { ...bounded, truncated: true };
  }
  return { truncated: true };
}
