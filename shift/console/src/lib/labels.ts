import type {
  AttemptState,
  AutonomyLevel,
  Harness,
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
  held: "attention",
  assigned: "info",
  running: "info",
  waiting: "attention",
  completed: "success",
  failed: "danger",
  canceled: "neutral",
};
export const attemptStateLabel: Record<AttemptState, string> = {
  assigned: "Starting",
  running: "Running",
  waiting: "Waiting",
  completed: "Finished",
  failed: "Failed",
  canceled: "Canceled",
  lost: "Node lost",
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
export const autonomyLabel: Record<AutonomyLevel, string> = {
  assist: "Assist",
  build: "Build",
  autopilot: "Autopilot",
};
export const autonomyMeaning: Record<AutonomyLevel, string> = {
  assist: "People start every job and merge.",
  build: "Labeled issues start jobs. People merge.",
  autopilot: "Merges when every gate passes.",
};
export const projectRoleLabel: Record<ProjectRole, string> = {
  maintainer: "Maintainer",
  developer: "Developer",
  viewer: "Viewer",
};
export const organizationRoleLabel: Record<OrganizationRole, string> = {
  owner: "Owner",
  admin: "Admin",
  operator: "Operator",
  member: "Member",
  viewer: "Viewer",
};
export const tokenScopeLabel: Record<TokenScope, string> = {
  "jobs:read": "Read jobs and projects",
  "jobs:write": "Start and steer jobs",
  "fleet:read": "Read the fleet",
  "audit:read": "Read the audit log",
};
export const priorityLabel = { urgent: "Urgent", normal: "Normal", low: "Low" } as const;
export const sourceLabel = {
  person: "Started by hand",
  api: "API",
  issue: "Issue",
  schedule: "Schedule",
  lictory: "Lictory",
  review: "Review",
} as const;
export const harnessLabel: Record<Harness, string> = {
  claude: "Claude Code",
  codex: "Codex",
  copilot: "GitHub Copilot",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  grok: "Grok Build",
  kiro: "Kiro",
  pi: "Pi",
  acp: "ACP agent",
};
export const wireLabel: Record<ModelWire, string> = {
  "openai-chat": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
};
export const runtimeModeLabel: Record<RuntimeMode, string> = {
  "approval-required": "Asks for everything",
  "auto-accept-edits": "Asks, except for edits",
  auto: "Agent decides when to ask",
  "full-access": "Never asks",
};
