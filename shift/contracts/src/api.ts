import { z } from "zod";
import type { AgentMode } from "./agent-versions.ts";
import { changeStates, jobStates, requestStates } from "./machines.ts";
import { agentRun } from "./evidence.ts";
import { usage } from "./events.ts";
import { causes, waitView } from "./causes.ts";
import type { CodingTool } from "./profiles.ts";
import { mergePolicy } from "./projects.ts";
import { publications } from "./work.ts";

// Request bodies and response shapes of the public API (`/api/v1`). The console, the CLI and
// customers' own automation use the same endpoints.

export const API = "/api/v1";

export const jobSourceKinds = [
  "person",
  "api",
  "issue",
  "pull",
  "pipeline",
  "schedule",
  "lictory",
  "review",
] as const;
export type JobSourceKind = (typeof jobSourceKinds)[number];
/**
 * Who decides about this job. `lictory`: Lictory owns the claim, the pull request, reviews, merges
 * and Done, and Shift only executes. Recorded once and never changed.
 */
export const jobAuthorities = ["shift", "lictory"] as const;

/** Files that go along with one task or message. */
export const MOST_FILES = 10;

export const startJobInput = z.object({
  projectId: z.string(),
  title: z.string().trim().max(200).default("").describe("Without it the agent names its change."),
  task: z.string().trim().max(50_000).default("").describe("Required without pull."),
  agentId: z.string().nullable().default(null),
  baseBranch: z.string().max(250).nullable().default(null),
  pull: z
    .int()
    .positive()
    .optional()
    .describe(
      "Number of an open pull or merge request in the project's repository. The job works on its branch. Without a task it repairs checks, conflicts and requested changes.",
    ),
  /** Kept open: it ends when a person finishes it, not when a turn does. Can change while the job lives. */
  interactive: z.boolean().default(false),
  /** Linked below the task. Content in base64. */
  files: z
    .array(z.object({ name: z.string().min(1).max(300), content: z.base64() }))
    .max(MOST_FILES)
    .optional(),
});
export const titleInput = z.object({ title: z.string().trim().min(1).max(200) });
export const messageInput = z.object({ text: z.string().trim().min(1).max(50_000) });
/** What a person may change when they run a failed or canceled job again. */
export const retryInput = z.object({
  message: z.string().trim().min(1).max(50_000).nullable().default(null),
  agentId: z.string().nullable().default(null),
  baseBranch: z.string().max(250).nullable().default(null),
});
export const answerInput = z.object({
  decision: z.enum(["approve", "deny", "answer"]),
  /** More than one only where the request takes several. */
  optionIds: z.array(z.string().max(200)).max(20).default([]),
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
  automaticBlockers: z.array(z.string()).optional(),
  readiness: z.object({
    state: z.enum(["waiting", "repairing", "ready", "needs_person", "unsupported"]),
    reason: z.string().nullable(),
  }),
  /** Checks the agent ran itself on what became this commit. */
  agentRuns: z.array(agentRun).optional(),
  warnings: z.array(z.string()).optional(),
  decisions: z.array(changeDecision).optional(),
  publishedHeadSha: z.string().nullable().optional(),
  mergeBy: mergePolicy.optional(),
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
  runNext: z.boolean(),
  source: z.object({
    kind: z.enum(jobSourceKinds),
    url: z.string().nullable(),
    label: z.string().nullable(),
  }),
  authority: z.enum(jobAuthorities),
  requestedBy: personRef.nullable(),
  agent: z
    .object({
      id: z.string(),
      name: z.string(),
      codingTool: z.string(),
      model: z.string().nullable(),
    })
    .nullable(),
  machine: z.object({ id: z.string(), name: z.string() }).nullable(),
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
export const jobStep = z.enum([
  "hold",
  "resume",
  "cancel",
  "retry",
  "interrupt",
  "finish",
  "publish",
]);
export const jobAction = z.enum([
  "rename",
  "runNext",
  "keepOpen",
  "message",
  "followUp",
  "openWorkspace",
]);
export const jobDetail = jobView.extend({
  task: z.string(),
  /** When task, transcript and diffs were deleted because the organization keeps them no longer. */
  detailsRemovedAt: z.string().nullable(),
  baseBranch: z.string(),
  summary: z.string().nullable(),
  error: z.string().nullable(),
  /** Whether its requester is done with a change no code host can merge. Null: not theirs to say. */
  settled: z.boolean().nullable(),
  /** What the agent handed over, each name as it is now. */
  files: z.array(z.object({ id: z.string(), name: z.string(), size: z.number() })),
  /** Accepted by POST /steps. Other actions have their own routes. */
  steps: z.array(jobStep),
  actions: z.array(jobAction),
  attempts: z.array(
    z.object({
      id: z.string(),
      generation: z.number().int(),
      state: z.string(),
      reason: z.string(),
      machine: z.string(),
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
  /** The generation of the request in the job log. */
  generation: z.number().int(),
  kind: z.enum(["permission", "question"]),
  title: z.string(),
  detail: z.string().nullable(),
  action: z.unknown().nullable(),
  options: z.array(z.object({ id: z.string(), label: z.string() })),
  /** Takes several of the options at once. */
  multiple: z.boolean(),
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
  /** The request is fine, and there is no work in it. */
  "nothing_to_do",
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
  action:
    | "needs_person"
    | "answer"
    | "retry"
    | "send_back"
    | "review"
    | "message"
    | "publish"
    | "take";
  reason: string | null;
  cause: string | null;
};
export type Attention = {
  outages?: {
    /** `repository`: one without a code host, known by its project. `branch`: a project's default one. */
    kind:
      | "model"
      | "host"
      | "repository"
      | "branch"
      | "machine"
      | "hub"
      /** Alerts reach nobody there: on a channel of the organization, or on one of the reader's own. */
      | "channel"
      | "own-channel"
      | "audit"
      | "deliveries"
      /** A version of a coding agent that failed on the machine that tried it. */
      | "agent-version"
      /** Of a plan on a machine: `<connection>:<machine>`. */
      | "sign-in";
    id: string;
    name: string;
    text: string;
    until?: string;
  }[];
  /** For who manages the organization: other people's failures of the last day. Nobody waits for them. */
  others?: {
    cause: string;
    projectId: string;
    count: number;
    /** Of the newest. */
    error: string | null;
    jobs: JobView[];
  }[];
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

/** One coding agent, for the whole organization. */
export type AgentVersionsView = {
  id: CodingTool;
  mode: AgentMode;
  /** What every machine is to have. */
  version: string | null;
  newest: string | null;
  publishedAt: string | null;
  /** When `automatic` takes the newest. */
  due: string | null;
  /** What `back` leads to. */
  back: string | null;
  /** A machine tried this one, and it did not work. */
  stopped: { version: string; nodeId: string; machine: string; reason: string; at: string } | null;
  checkedAt: string | null;
  /** Why the hub cannot ask the registry. */
  problem: string | null;
  choices: string[];
};
export type MachineAgentView = {
  id: CodingTool;
  /** What the next job gets. */
  version: string | null;
  /** `waiting`: another machine of its pool goes first. `image`: its image brings it. */
  state: "current" | "installing" | "waiting" | "failed" | "image" | "off" | "none";
  next?: string | null;
  /** With `waiting`: the machine that tries it. */
  first?: string | null;
  error?: string | null;
};
