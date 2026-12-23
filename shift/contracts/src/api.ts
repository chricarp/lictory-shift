import { z } from "zod";
import { changeStates, jobStates, requestStates } from "./machines.ts";
import { usage } from "./events.ts";
import { causes, waitView } from "./causes.ts";
import { publications } from "./work.ts";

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

export const groupChoices = ["kept", "dropped"] as const;
export type GroupChoice = (typeof groupChoices)[number];

export const startJobInput = z.object({
  projectId: z.string(),
  title: z.string().trim().min(1).max(200),
  task: z.string().trim().min(1).max(50_000),
  profileId: z.string().nullable().default(null),
  baseBranch: z.string().max(250).nullable().default(null),
  /** Kept open: it ends when a person finishes it, not when a turn does. Can change while the job lives. */
  interactive: z.boolean().default(false),
  priority: z.enum(["urgent", "normal", "low"]).default("normal"),
  /** Other agents that do the same task beside it. A person keeps one result. */
  alsoProfileIds: z.array(z.string()).max(2).default([]),
});
export const messageInput = z.object({ text: z.string().trim().min(1).max(50_000) });
/** What a person may change when they run a failed or canceled job again. */
export const retryInput = z.object({
  message: z.string().trim().min(1).max(50_000).nullable().default(null),
  profileId: z.string().nullable().default(null),
  baseBranch: z.string().max(250).nullable().default(null),
});
export const answerInput = z.object({
  decision: z.enum(["approve", "deny", "answer"]),
  optionId: z.string().max(200).nullable().default(null),
  text: z.string().max(20_000).nullable().default(null),
});

export const personRef = z.object({ id: z.string(), name: z.string() });
export const changeDecision = z.enum([
  "approve",
  "withdraw-approval",
  "merge",
  "rerun-review",
  "override-review",
]);
export type ChangeDecision = z.infer<typeof changeDecision>;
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
  autopilotBlockers: z.array(z.string()).optional(),
  warnings: z.array(z.string()).optional(),
  decisions: z.array(changeDecision).optional(),
  publishedHeadSha: z.string().nullable().optional(),
  fourEyes: z.boolean().optional(),
  reviewJobId: z.string().nullable().optional(),
  missingChecks: z.array(z.string()).optional(),
  evidence: z
    .array(
      z.object({
        kind: z.enum(["check", "review", "agent_review", "approval"]),
        name: z.string(),
        conclusion: z.enum(["pending", "success", "failure", "neutral"]),
        userId: z.string().nullable(),
        url: z.string().nullable(),
        detail: z.string().nullable(),
        at: z.string(),
        required: z.boolean(),
        discounted: z.string().nullable(),
      }),
    )
    .optional(),
  mergedSha: z.string().nullable(),
  /** The last thing the host refused, with what to do. */
  problem: z.string().nullable(),
});
export const jobView = z.object({
  id: z.string(),
  name: z.string(),
  title: z.string(),
  state: z.enum(jobStates),
  /** The only reason to show for a job that does not run. Null: it runs, or has ended. */
  wait: waitView.nullable(),
  /** Why a failed job failed. */
  cause: z.enum(causes).nullable(),
  /** The text of `wait`, or why someone canceled it. */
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
  /** The same task was given to several agents. Without a choice, none of them gets a pull request. */
  group: z.object({ id: z.string(), choice: z.enum(groupChoices).nullable() }).nullable(),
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
  /** When task, transcript and diffs were deleted because the organization keeps them no longer. */
  detailsRemovedAt: z.string().nullable(),
  baseBranch: z.string(),
  /** Every job of its group, itself included. Empty: it has none. */
  peers: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      agent: z.string(),
      state: z.enum(jobStates),
      choice: z.enum(groupChoices).nullable(),
      costMicroUsd: z.number().int().nullable(),
      startedAt: z.string().nullable(),
      endedAt: z.string().nullable(),
      files: z.number().int(),
      additions: z.number().int(),
      deletions: z.number().int(),
    }),
  ),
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
      cause: z.enum(causes).nullable(),
      error: z.string().nullable(),
      /** What became of its work on the code host. Null: it did not get that far. */
      publication: z.enum(publications).nullable(),
      startSha: z.string().nullable(),
      headSha: z.string().nullable(),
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
  /** Signed in with a password, where the organization also asks for a second factor. */
  "second_factor",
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
  states?: JobView["state"][];
  topic: "job" | "log" | "usage" | "request" | "node" | "project" | "settings";
  id: string;
  projectId?: string;
};

export type AttentionKind =
  | "question"
  | "permission"
  | "failed"
  | "change_blocked"
  | "change_ready"
  | "message";
export type AttentionItem = {
  kind: AttentionKind;
  job: JobView;
  requestId?: string;
  request?: RequestView;
  since: string;
  mine: boolean;
  action: "answer" | "retry" | "send_back" | "review" | "message" | "publish" | "take";
  reason: string | null;
  cause: string | null;
};
export type Attention = {
  items: AttentionItem[];
  counts: Record<AttentionKind, number>;
  total: number;
  causes: { cause: string; count: number }[];
  next: string | null;
};
export type Summary = {
  since: string;
  finished: number;
  merged: number;
  waiting: number;
  failed: Record<string, number>;
  costMicroUsd: number | null;
  unpriced: number;
};
