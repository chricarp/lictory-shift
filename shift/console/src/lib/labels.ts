import type {
  AttemptState,
  MergePolicy,
  CodingTool,
  JobState,
  ModelWire,
  NodeState,
  OrganizationRole,
  ProjectRole,
  RuntimeMode,
  TokenScope,
} from "@lictory/shift-contracts";

export type Tone = "neutral" | "info" | "attention" | "success" | "danger" | "merged";
export type AttemptReason = "start" | "retry" | "recovery" | "follow_up" | "review";

export const jobStateLabel: Record<JobState, string> = {
  queued: "Queued",
  held: "On hold",
  assigned: "Starting",
  running: "Running",
  waiting: "Waiting",
  completed: "Finished",
  failed: "Failed",
  canceled: "Canceled",
};
export const jobStateTone: Record<JobState, Tone> = {
  queued: "neutral",
  held: "neutral",
  assigned: "info",
  running: "info",
  waiting: "attention",
  completed: "success",
  failed: "danger",
  canceled: "neutral",
};
const causes: Partial<Record<string, string>> = {
  agent: "the agent gave up",
  setup: "setup",
  provider: "the model provider",
  rate_limit: "a rate limit",
  budget: "a spent budget",
  host: "the code host",
  node: "a lost machine",
  hub: "the hub was away",
  memory: "out of memory",
  time_limit: "the time limit",
  checks: "checks",
};
/** The same, where nothing stands before it. */
export const causeWords = (cause: string | null) => {
  const words = causeLabel(cause).replace(/^(an?|the) /, "");
  return words.charAt(0).toUpperCase() + words.slice(1);
};
export const causeLabel = (cause: string | null) => causes[cause ?? "agent"] ?? "other reasons";
export const attemptStateLabel: Record<AttemptState, string> = {
  assigned: "Starting",
  running: "Running",
  waiting: "Waiting",
  completed: "Finished",
  failed: "Failed",
  canceled: "Canceled",
  lost: "Machine lost",
  released: "Handed back",
};
export const attemptReasonLabel: Record<AttemptReason, string> = {
  start: "First run",
  retry: "Retry",
  recovery: "Recovery",
  follow_up: "Sent back",
  review: "Review",
};
export const nodeStateLabel: Record<NodeState, string> = {
  active: "Active",
  draining: "Draining",
  quarantined: "Quarantined",
  removed: "Removed",
};
export const mergeOptions = [
  { value: "person", label: "A person" },
  { value: "second", label: "A second person" },
  { value: "shift", label: "Shift when all requirements pass" },
] as const satisfies readonly { value: MergePolicy; label: string }[];
export const projectRoleLabel: Record<ProjectRole, string> = {
  maintainer: "Maintainer",
  developer: "Developer",
  viewer: "Viewer",
};
export const organizationRoleLabel: Record<OrganizationRole, string> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
  viewer: "Viewer",
};
export const tokenScopeLabel: Record<TokenScope, string> = {
  "jobs:read": "Read jobs and projects",
  "jobs:write": "Start and steer jobs",
  "machines:read": "Read machines",
  "machines:write": "Add, drain and resume machines across the organization",
  "usage:read": "Read the spend of everyone",
  "audit:read": "Read the audit log",
};
export const sourceLabel = {
  person: "Started by hand",
  api: "API",
  issue: "Issue",
  pull: "Pull request",
  pipeline: "Pipeline",
  schedule: "Schedule",
  lictory: "Lictory",
  review: "Review",
} as const;
export const codingToolLabel: Record<CodingTool, string> = {
  claude: "Claude Code",
  codex: "Codex",
  copilot: "GitHub Copilot",
  opencode: "OpenCode",
  pi: "Pi",
};
export const wireLabel: Record<ModelWire, string> = {
  "openai-chat": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
};
export const runtimeModeLabel: Record<RuntimeMode, string> = {
  "full-access": "On its own",
  "auto-accept-edits": "Asks before commands",
};
