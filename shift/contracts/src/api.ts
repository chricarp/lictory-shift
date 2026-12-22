import { z } from "zod";
import { changeStates, jobStates, requestStates } from "./machines.ts";
import { usage } from "./events.ts";

// Request bodies and response shapes of the public API (`/api/v1`). The console, the CLI and
// customers' own automation use the same endpoints.

export const API = "/api/v1";

export const jobSourceKinds = ["person", "api", "issue", "schedule", "lictory", "review"] as const;
export type JobSourceKind = (typeof jobSourceKinds)[number];
/**
 * Who decides about this job. `lictory`: Lictory owns the claim, the pull request, reviews, merges
 * and Done, and Shift only executes. Recorded once and never changed.
 */
export const jobAuthorities = ["shift", "lictory"] as const;

export const startJobInput = z.object({
  projectId: z.string(),
  title: z.string().trim().min(1).max(200),
  task: z.string().trim().min(1).max(50_000),
  profileId: z.string().nullable().default(null),
  baseBranch: z.string().max(250).nullable().default(null),
  /** A workspace a person drives. It ends when they finish it, not when a turn does. */
  interactive: z.boolean().default(false),
  priority: z.enum(["urgent", "normal", "low"]).default("normal"),
});
export const messageInput = z.object({ text: z.string().trim().min(1).max(50_000) });
export const answerInput = z.object({
  decision: z.enum(["approve", "deny", "answer"]),
  optionId: z.string().max(200).nullable().default(null),
  text: z.string().max(20_000).nullable().default(null),
});

export const personRef = z.object({ id: z.string(), name: z.string() });
export const changeView = z.object({
  state: z.enum(changeStates),
  branch: z.string().nullable(),
  headSha: z.string().nullable(),
  number: z.number().int().nullable(),
  url: z.string().nullable(),
  checks: z.enum(["none", "pending", "passed", "failed"]),
  review: z.enum(["none", "approved", "changes_requested"]),
  /** Why Shift or a person cannot merge now. Empty: every gate passes. */
  blockers: z.array(z.string()),
  mergedSha: z.string().nullable(),
  /** The last thing the host refused, with what to do. */
  problem: z.string().nullable(),
});
export const jobView = z.object({
  id: z.string(),
  name: z.string(),
  title: z.string(),
  state: z.enum(jobStates),
  /** Why a queued or held job is not running. */
  reason: z.string().nullable(),
  projectId: z.string(),
  interactive: z.boolean(),
  priority: z.enum(["urgent", "normal", "low"]),
  source: z.object({
    kind: z.enum(jobSourceKinds),
    url: z.string().nullable(),
    label: z.string().nullable(),
  }),
  authority: z.enum(jobAuthorities),
  requestedBy: personRef.nullable(),
  profile: z
    .object({ id: z.string(), name: z.string(), harness: z.string(), model: z.string().nullable() })
    .nullable(),
  node: z.object({ id: z.string(), name: z.string() }).nullable(),
  generation: z.number().int(),
  openRequests: z.number().int(),
  change: changeView,
  usage: usage.extend({ costMicroUsd: z.number().int().nullable() }),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  updatedAt: z.string(),
});
export type JobView = z.infer<typeof jobView>;
export const jobDetail = jobView.extend({
  task: z.string(),
  summary: z.string().nullable(),
  error: z.string().nullable(),
  /** What this person can do with it now. */
  steps: z.array(z.string()),
  attempts: z.array(
    z.object({
      id: z.string(),
      generation: z.number().int(),
      state: z.string(),
      reason: z.string(),
      node: z.string(),
      startedAt: z.string().nullable(),
      endedAt: z.string().nullable(),
      error: z.string().nullable(),
    }),
  ),
});
export type JobDetail = z.infer<typeof jobDetail>;
export const requestView = z.object({
  id: z.string(),
  jobId: z.string(),
  jobName: z.string(),
  jobTitle: z.string(),
  projectId: z.string(),
  /** Together they name the `request` event in the job's log. */
  generation: z.number().int(),
  externalId: z.string(),
  kind: z.enum(["permission", "question"]),
  title: z.string(),
  detail: z.string().nullable(),
  action: z.unknown().nullable(),
  options: z.array(z.object({ id: z.string(), label: z.string() })),
  state: z.enum(requestStates),
  answer: answerInput.nullable(),
  answeredBy: personRef.nullable(),
  createdAt: z.string(),
});
export type RequestView = z.infer<typeof requestView>;
export const jobEventView = z.object({
  seq: z.number().int(),
  generation: z.number().int(),
  type: z.string(),
  at: z.string(),
  data: z.record(z.string(), z.unknown()),
});
export type JobEventView = z.infer<typeof jobEventView>;

export const apiErrorKinds = [
  "unauthenticated",
  "forbidden",
  "not_found",
  "invalid",
  "conflict",
  "rate_limited",
  "unavailable",
] as const;
export type ApiErrorKind = (typeof apiErrorKinds)[number];
export type ApiError = { error: { kind: ApiErrorKind; message: string } };

/** Topics of the organization's live stream. A client refetches what a topic names. */
export type LiveEvent = {
  topic: "job" | "request" | "node" | "project" | "settings";
  id: string;
  projectId?: string;
};
