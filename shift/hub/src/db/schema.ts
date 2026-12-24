import type { Method, Preferences, Seen } from "@lictory/shift-contracts/notifications";
import type {
  AgentMode,
  AgentRelease,
  AttemptState,
  BranchRun,
  Cause,
  JobInput,
  Wait,
  OidcSettings,
  OrganizationSettings,
  ProjectEnvironment,
  secretScopes,
  OrganizationRole,
  ChangeState,
  CodingTool,
  JobEventType,
  JobState,
  MachineReport,
  ModelEntry,
  ModelWire,
  NodeReach,
  NodeState,
  ProjectPolicy,
  ProjectRole,
  RequestState,
  RuntimeMode,
  TokenScope,
  CredentialKind,
  ModelProvider,
  SignInState,
  JobSourceKind,
  DiffFile,
  Publication,
} from "@lictory/shift-contracts";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  customType,
  index,
  date,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { organization, user } from "./auth-schema.ts";

// Every table an organization owns carries `organization_id`, and every query names it.

/** Its parts are looked up when machines may need it. */
export type KnownRelease = Omit<AgentRelease, "parts"> & { parts?: AgentRelease["parts"] };
/** A machine it failed on. No machine is offered it any more. */
export type StoppedVersion = {
  nodeId: string;
  machine: string;
  reason: string;
  at: string;
  /** Its agent did not begin this job. */
  jobId?: string;
};
export type MachineAgent = {
  use: string | null;
  since: string;
  /** The versions a job ended well with on this machine, the last one first. */
  ran: string[];
  previous: string | null;
  /** What it is on its way to. */
  next: string | null;
};

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });
const at = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const created = () => at("created_at").notNull().defaultNow();
const org = () =>
  text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });

/** Written when somebody first changes one; read through `domain/settings.ts`, which knows the defaults. */
export const organizationSetting = pgTable("organization_setting", {
  organizationId: org().primaryKey(),
  settings: jsonb("settings").$type<Partial<OrganizationSettings>>().notNull(),
});

/** Encrypted with SHIFT_ENCRYPTION_KEY, bound to its row by `purpose`. Read only through `domain/secrets.ts`. */
export const secret = pgTable("secret", {
  id: text("id").primaryKey(),
  organizationId: org(),
  purpose: text("purpose").notNull(),
  ciphertext: bytea("ciphertext").notNull(),
  createdAt: created(),
});

export const authLimit = pgTable(
  "auth_limit",
  {
    key: text("key").primaryKey(),
    attempts: integer("attempts").notNull(),
    expiresAt: at("expires_at").notNull(),
  },
  (t) => [index("auth_limit_expiry").on(t.expiresAt)],
);

export const setupComplete = pgTable("setup_complete", {
  id: boolean("id").primaryKey().default(true),
  createdAt: created(),
});

export const accessLink = pgTable(
  "access_link",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    hash: text("hash").notNull().unique(),
    createdBy: text("created_by")
      .notNull()
      .references(() => user.id),
    email: text("email").notNull(),
    role: text("role").$type<OrganizationRole>().notNull(),
    /** Only password resets target a particular membership. */
    membershipId: text("membership_id"),
    expiresAt: at("expires_at").notNull(),
    createdAt: created(),
  },
  (t) => [index("access_link_org").on(t.organizationId, t.email)],
);

export const signInProvider = pgTable("sign_in_provider", {
  organizationId: org().primaryKey(),
  settings: jsonb("settings").$type<OidcSettings>().notNull(),
  secretId: text("secret_id")
    .notNull()
    .references(() => secret.id),
  revision: text("revision").notNull(),
  /** The last real sign-in an owner tried with these settings. Sign-on is enforced only after one worked. */
  test: jsonb("test").$type<SignInTest | null>(),
  /** Set: the directory manages accounts at `/scim/v2` with this token. */
  scimTokenHash: text("scim_token_hash").unique(),
});
export type SignInTest = {
  at: string;
  ok: boolean;
  reason: string | null;
  email: string | null;
  role: OrganizationRole | null;
};

export const federatedIdentity = pgTable(
  "federated_identity",
  {
    organizationId: org(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id),
    issuer: text("issuer"),
    subject: text("subject"),
    /** What the directory calls this person, given back to it on every read. */
    externalId: text("external_id"),
    /** Only roles provisioned through OIDC follow subsequent changes in claims. */
    managedRole: boolean("managed_role").notNull().default(false),
    /** A removed member must be invited back, even with just-in-time provisioning. */
    blocked: boolean("blocked").notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.userId] }),
    uniqueIndex("federated_subject").on(t.organizationId, t.issuer, t.subject),
  ],
);

export const auditWebhook = pgTable("audit_webhook", {
  organizationId: org().primaryKey(),
  secretId: text("secret_id")
    .notNull()
    .references(() => secret.id),
  url: text("url").notNull(),
  /** Entries go out one after the other in the order of the chain. This one went last. */
  deliveredSeq: bigint("delivered_seq", { mode: "number" }).notNull(),
  deliveredAt: at("delivered_at"),
  failures: integer("failures").notNull().default(0),
  problem: text("problem"),
  failingSince: at("failing_since"),
  runAt: at("run_at").notNull().defaultNow(),
});

export const apiToken = pgTable("api_token", {
  id: text("id").primaryKey(),
  organizationId: org(),
  name: text("name").notNull(),
  hash: text("hash").notNull().unique(),
  /** Null: a service account, which acts as itself. */
  userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
  scopes: jsonb("scopes").$type<TokenScope[]>().notNull(),
  /** Null: every project its owner reaches. A service account always names its projects. */
  projectIds: jsonb("project_ids").$type<string[] | null>(),
  createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
  createdAt: created(),
  expiresAt: at("expires_at"),
  revokedAt: at("revoked_at"),
  lastUsedAt: at("last_used_at"),
});

// ------------------------------------------------------------------ fleet

export const pool = pgTable(
  "pool",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    name: text("name").notNull(),
    /** Work without a named pool runs here. */
    isDefault: boolean("is_default").notNull().default(false),
    /** Null: any project. Otherwise only these, which is how teams that must not meet are kept apart. */
    projectIds: jsonb("project_ids").$type<string[] | null>(),
    createdAt: created(),
  },
  (t) => [
    uniqueIndex("pool_name").on(t.organizationId, t.name),
    uniqueIndex("pool_default")
      .on(t.organizationId)
      .where(sql`${t.isDefault}`),
  ],
);

export const enrollmentToken = pgTable("enrollment_token", {
  id: text("id").primaryKey(),
  organizationId: org(),
  poolId: text("pool_id")
    .notNull()
    .references(() => pool.id, { onDelete: "cascade" }),
  hash: text("hash").notNull().unique(),
  createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
  serviceId: text("service_id").references(() => apiToken.id, { onDelete: "cascade" }),
  createdAt: created(),
  expiresAt: at("expires_at").notNull(),
  usedAt: at("used_at"),
});

export const node = pgTable(
  "machine",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    poolId: text("pool_id")
      .notNull()
      .references(() => pool.id),
    name: text("name").notNull(),
    /** Whose code may go to this machine: what whoever let it in may read. */
    reach: text("reach").$type<NodeReach>().notNull(),
    state: text("state").$type<NodeState>().notNull().default("active"),
    credentialHash: text("credential_hash").notNull().unique(),
    machine: jsonb("machine").$type<MachineReport>().notNull(),
    lastSeenAt: at("last_seen_at").notNull(),
    refusing: boolean("refusing").notNull().default(false),
    lastError: jsonb("last_error").$type<{ message: string; at: string } | null>(),
    /** Which version of each coding agent its jobs get. Those its image brings are not here. */
    agents: jsonb("agents")
      .$type<Partial<Record<CodingTool, MachineAgent>>>()
      .notNull()
      .default({}),
    createdAt: created(),
  },
  (t) => [index("machine_org").on(t.organizationId)],
);

/** What an organization wants of each coding agent, and what the registry has. */
export const agentVersions = pgTable(
  "agent_versions",
  {
    organizationId: org(),
    tool: text("tool").$type<CodingTool>().notNull(),
    mode: text("mode").$type<AgentMode>().notNull().default("automatic"),
    /** With `held` and `fixed`. */
    version: text("version"),
    /** With `automatic`: somebody took this one before it was due. */
    taken: text("taken"),
    /** What the vendor calls stable, where it does. */
    stable: text("stable"),
    newest: text("newest"),
    /** The newest first. */
    releases: jsonb("releases").$type<KnownRelease[]>().notNull().default([]),
    stopped: jsonb("stopped").$type<Record<string, StoppedVersion>>().notNull().default({}),
    checkedAt: at("checked_at"),
    nextCheckAt: at("next_check_at").notNull().defaultNow(),
    /** Why the last look at the registry failed. */
    problem: text("problem"),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.tool] }),
    index("agent_versions_due").on(t.nextCheckAt),
  ],
);

/** When a machine in service was silent. The worker notes it, so it is right to a few seconds. */
export const machineOutage = pgTable(
  "machine_outage",
  {
    organizationId: org(),
    nodeId: text("machine_id")
      .notNull()
      .references(() => node.id, { onDelete: "cascade" }),
    from: at("from").notNull(),
    /** Null: it still is. */
    to: at("to"),
  },
  (t) => [
    primaryKey({ columns: [t.nodeId, t.from] }),
    uniqueIndex("machine_outage_open")
      .on(t.nodeId)
      .where(sql`${t.to} is null`),
  ],
);

// ----------------------------------------------------------------- models

export const modelConnection = pgTable(
  "model_connection",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    name: text("name").notNull(),
    provider: text("provider").$type<ModelProvider>().notNull(),
    credentialKind: text("credential_kind").$type<CredentialKind>().notNull(),
    /** Set for `person`: the only one whose own work may use it. */
    ownerUserId: text("owner_user_id").references(() => user.id, { onDelete: "cascade" }),
    wires: jsonb("wires").$type<ModelWire[]>().notNull(),
    baseUrl: text("base_url"),
    secretId: text("secret_id").references(() => secret.id, { onDelete: "set null" }),
    /** Set for `plan` and `tool-token`: which tool signs in with it. */
    codingTool: text("coding_tool").$type<CodingTool>(),
    models: jsonb("models").$type<ModelEntry[]>().notNull(),
    enabled: boolean("enabled").notNull().default(true),
    /** Why the provider did not answer when it was last asked, at `checkedAt`. */
    problem: text("problem"),
    checkedAt: at("checked_at"),
    createdAt: created(),
    /** Its secret is gone. The row stays for the archived agents that name it. */
    removedAt: at("removed_at"),
  },
  (t) => [
    uniqueIndex("model_connection_name")
      .on(t.organizationId, t.name)
      .where(sql`${t.removedAt} is null`),
  ],
);

/**
 * Where a plan is signed in, as each machine reports it. The login itself never leaves the machine.
 * One that ended stays, so that its owner sees where to sign in again.
 */
export const machineSignIn = pgTable(
  "machine_sign_in",
  {
    organizationId: org(),
    connectionId: text("connection_id")
      .notNull()
      .references(() => modelConnection.id, { onDelete: "cascade" }),
    nodeId: text("machine_id")
      .notNull()
      .references(() => node.id, { onDelete: "cascade" }),
    serial: text("serial").notNull(),
    state: text("state").$type<SignInState>().notNull(),
    account: text("account"),
    until: at("until"),
    problem: text("problem"),
    checkedAt: at("checked_at"),
    /** Somebody signed out. The machine forgets this one as soon as it hears of it. */
    leaving: boolean("leaving").notNull().default(false),
    createdAt: created(),
  },
  (t) => [
    primaryKey({ columns: [t.connectionId, t.nodeId] }),
    index("machine_sign_in_machine").on(t.organizationId, t.nodeId),
  ],
);

export const agent = pgTable(
  "agent",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    name: text("name").notNull(),
    codingTool: text("coding_tool").$type<CodingTool>().notNull(),
    connectionId: text("connection_id").references(() => modelConnection.id),
    model: text("model"),
    /** Agents it may hand parts of a job to. */
    helpers: jsonb("helpers").$type<string[]>().notNull().default([]),
    options: jsonb("options").$type<Record<string, string | boolean>>().notNull().default({}),
    runtimeMode: text("runtime_mode").$type<RuntimeMode>().notNull(),
    maxMinutes: integer("max_minutes").notNull().default(120),
    archivedAt: at("archived_at"),
    createdAt: created(),
  },
  (t) => [
    uniqueIndex("agent_name")
      .on(t.organizationId, t.name)
      .where(sql`${t.archivedAt} is null`),
  ],
);

/** One virtual key per attempt. The gateway accepts it only while the attempt is live. */
export const gatewayKey = pgTable(
  "gateway_key",
  {
    hash: text("hash").primaryKey(),
    organizationId: org(),
    attemptId: text("attempt_id")
      .notNull()
      .references(() => attempt.id, { onDelete: "cascade" }),
    connectionId: text("connection_id")
      .notNull()
      .references(() => modelConnection.id, { onDelete: "cascade" }),
    /** The only models it may ask for, as the agent named them when the attempt began. */
    models: jsonb("models").$type<string[]>().notNull(),
    /** The project or its machine named the hosts this attempt reaches. */
    hostsLimited: boolean("hosts_limited").notNull().default(false),
    createdAt: created(),
  },
  (t) => [index("gateway_attempt").on(t.attemptId)],
);

/** What calls in flight may still cost, counted against a budget until they are settled. */
export const modelCall = pgTable(
  "model_call",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    projectId: text("project_id").notNull(),
    tokens: bigint("tokens", { mode: "number" }).notNull(),
    microUsd: bigint("micro_usd", { mode: "number" }).notNull(),
    /** What a hub that dies after forwarding the request could account for without the reply. */
    estimate: jsonb("estimate").$type<{
      jobId: string;
      attemptId: string;
      model: string;
      inputTokens: number;
      costMicroUsd: number | null;
    }>(),
    createdAt: created(),
    expiresAt: at("expires_at").notNull(),
  },
  (t) => [index("model_call_org").on(t.organizationId)],
);

/** One row per model call that went through the gateway, or per usage report of a coding tool that signs in by itself. */
export const usageRecord = pgTable(
  "usage_record",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    projectId: text("project_id").notNull(),
    jobId: text("job_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    model: text("model"),
    source: text("source").$type<"gateway" | "codingTool">().notNull(),
    /** All input, with what was read from and written to a cache. */
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull(),
    cachedInputTokens: bigint("cached_input_tokens", { mode: "number" }).notNull(),
    cacheWriteTokens: bigint("cache_write_tokens", { mode: "number" }).notNull().default(0),
    outputTokens: bigint("output_tokens", { mode: "number" }).notNull(),
    /** Null: the price is unknown. Never treated as zero. */
    costMicroUsd: bigint("cost_micro_usd", { mode: "number" }),
    /** Only for an unpriced call. Budgets charge its upper bound, usage still reports it as unpriced. */
    unpricedMicroUsd: bigint("unpriced_micro_usd", { mode: "number" }).notNull().default(0),
    /** The call broke off before the provider said what it used; the tokens are counted from its bytes. */
    estimated: boolean("estimated").notNull().default(false),
    at: created(),
  },
  (t) => [index("usage_org_at").on(t.organizationId, t.at), index("usage_job").on(t.jobId)],
);

export const budget = pgTable(
  "budget",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    projectId: text("project_id").references(() => project.id, { onDelete: "cascade" }),
    period: text("period").$type<"day" | "month">().notNull(),
    limitMicroUsd: bigint("limit_micro_usd", { mode: "number" }),
    limitTokens: bigint("limit_tokens", { mode: "number" }),
    createdAt: created(),
  },
  (t) => [index("budget_org").on(t.organizationId)],
);

// --------------------------------------------------------------- projects

/** A code host or a Lictory server. `config` holds what is not secret (app id, base URL, installation). */
export const connection = pgTable(
  "connection",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    kind: text("kind").$type<"github" | "gitlab" | "lictory">().notNull(),
    name: text("name").notNull(),
    config: jsonb("config").$type<Record<string, unknown>>().notNull(),
    secretId: text("secret_id").references(() => secret.id, { onDelete: "set null" }),
    runnerOwner: text("runner_owner"),
    runnerUntil: at("runner_until"),
    webhookSecretId: text("webhook_secret_id").references(() => secret.id, {
      onDelete: "set null",
    }),
    /** Why the host did not answer when it was last asked, at `checkedAt`. */
    problem: text("problem"),
    checkedAt: at("checked_at"),
    createdAt: created(),
  },
  (t) => [uniqueIndex("connection_name").on(t.organizationId, t.name)],
);

export const project = pgTable(
  "project",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    name: text("name").notNull(),
    key: text("key").notNull(),
    visibility: text("visibility").$type<"organization" | "private">().notNull(),
    connectionId: text("connection_id").references(() => connection.id),
    repository: text("repository").notNull(),
    cloneUrl: text("clone_url").notNull(),
    defaultBranch: text("default_branch").notNull(),
    defaultAgentId: text("default_agent_id").references(() => agent.id),
    instructions: text("instructions").notNull().default(""),
    setupCommand: text("setup_command"),
    /** Read through `projectEnvironment`, which knows the defaults. */
    environment: jsonb("environment").$type<Partial<ProjectEnvironment>>().notNull().default({}),
    policy: jsonb("policy").$type<ProjectPolicy>().notNull(),
    /** Every policy change adds one. A merge names the version and the person it acted under. */
    policyVersion: integer("policy_version").notNull().default(1),
    policyChangedBy: text("policy_changed_by").references(() => user.id, { onDelete: "set null" }),
    /** Set: Lictory decides about this project's work, and Shift starts nothing here by itself. */
    lictoryConnectionId: text("lictory_connection_id").references(() => connection.id),
    nextJobNumber: integer("next_job_number").notNull().default(1),
    issuePoll: text("issue_poll"),
    /** How the default branch stands, per workflow. */
    pipelines: jsonb("pipelines").$type<Record<string, BranchRun>>().notNull().default({}),
    pausedAt: at("paused_at"),
    /** Paused by the emergency stop, and by nobody before it. */
    stopped: boolean("stopped").notNull().default(false),
    archivedAt: at("archived_at"),
    createdAt: created(),
  },
  (t) => [uniqueIndex("project_key").on(t.organizationId, t.key)],
);

export const projectSecret = pgTable(
  "project_secret",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    organizationId: org(),
    scope: text("scope").$type<(typeof secretScopes)[number]>().notNull(),
    secretId: text("secret_id")
      .notNull()
      .references(() => secret.id),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.name] })],
);

export const projectMember = pgTable(
  "project_member",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: text("role").$type<ProjectRole>().notNull(),
    /** From a group of the directory. Whoever leaves that group loses it. */
    managed: boolean("managed").notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.userId] })],
);

export const schedule = pgTable(
  "schedule",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    task: text("task").notNull(),
    agentId: text("agent_id").references(() => agent.id),
    cron: text("cron").notNull(),
    timeZone: text("time_zone").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    /** The accountable person. Its jobs stop when they lose access. */
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    nextRunAt: at("next_run_at"),
    lastRunAt: at("last_run_at"),
    lastJobId: text("last_job_id"),
    /** Why its last occurrence started nothing, or why it is off. */
    problem: text("problem"),
    /** Occurrences in a row that started nothing. */
    skipped: integer("skipped").notNull().default(0),
    createdAt: created(),
  },
  (t) => [
    index("schedule_due")
      .on(t.nextRunAt)
      .where(sql`${t.enabled}`),
  ],
);

// ------------------------------------------------------------------- jobs

export const trigger = pgTable(
  "trigger",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    template: text("template").notNull(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agent.id),
    secretHash: text("secret_hash").notNull(),
    /** Who made the secret, and so may know it. */
    secretBy: text("secret_by").references(() => user.id, { onDelete: "set null" }),
    enabled: boolean("enabled").notNull(),
  },
  (t) => [uniqueIndex("trigger_name").on(t.projectId, t.name)],
);

export const job = pgTable(
  "job",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    number: integer("number").notNull(),
    title: text("title").notNull(),
    /** A person or the agent gave it its title. Until then the title is cut from the task. */
    named: boolean("named").notNull().default(true),
    task: text("task").notNull(),
    interactive: boolean("interactive").notNull().default(false),
    runNext: boolean("run_next").notNull().default(false),
    state: text("state").$type<JobState>().notNull().default("queued"),
    reason: text("reason"),
    /** Why it does not run, when it could tell. The queue works out the rest. */
    wait: jsonb("wait").$type<Wait | null>(),
    /** Waiting for a person without a node. */
    parkedAt: at("parked_at"),
    /** Held by the emergency stop, and by nobody before it. */
    stopped: boolean("stopped").notNull().default(false),
    /** Why it failed. */
    cause: text("cause").$type<Cause>(),
    authority: text("authority").$type<"shift" | "lictory">().notNull().default("shift"),
    /** Its agent only reads: nothing it changes is saved or pushed. */
    readOnly: boolean("read_only").notNull().default(false),
    sourceKind: text("source_kind").$type<JobSourceKind>().notNull(),
    /** Unique per project, so the same issue, delivery or occurrence never starts two jobs. */
    sourceKey: text("source_key"),
    sourceHash: text("source_hash"),
    sourceUrl: text("source_url"),
    sourceLabel: text("source_label"),
    /** The person accountable for this job. */
    requestedBy: text("requested_by").references(() => user.id, { onDelete: "set null" }),
    /** Who asked for it in Lictory. It is only read: it allows nothing here. */
    requester: jsonb("requester").$type<{ id: string; name: string } | null>(),
    /** Whoever last asked for it to run: by starting, resuming, retrying or sending it back. Null: Shift itself. */
    runBy: text("run_by").references(() => user.id, { onDelete: "set null" }),
    requestedByToken: text("requested_by_token").references(() => apiToken.id, {
      onDelete: "set null",
    }),
    agentId: text("agent_id")
      .notNull()
      .references(() => agent.id),
    baseBranch: text("base_branch").notNull(),
    baseSha: text("base_sha"),
    branch: text("branch").notNull(),
    /** Raised by every assignment. An older generation can change nothing. */
    generation: integer("generation").notNull().default(0),
    /** Why the next attempt runs, and what it is told besides the task. */
    nextReason: text("next_reason").$type<AttemptReason>().notNull().default("start"),
    handoff: text("handoff"),
    /** Attempts lost in a row, for no known reason and without saving anything new. */
    recoveries: integer("recoveries").notNull().default(0),
    followUps: integer("follow_ups").notNull().default(0),
    checkpointRef: text("checkpoint_ref"),
    checkpointSha: text("checkpoint_sha"),
    notBefore: at("not_before"),
    dismissedGeneration: integer("dismissed_generation"),
    /** Its transcript and instructions were removed when their time was over. */
    detailsRemovedAt: at("details_removed_at"),
    stateSince: at("state_since").notNull().defaultNow(),
    lastEventSeq: integer("last_event_seq").notNull().default(0),
    lastInputSeq: integer("last_input_seq").notNull().default(0),
    summary: text("summary"),
    error: text("error"),
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull().default(0),
    cachedInputTokens: bigint("cached_input_tokens", { mode: "number" }).notNull().default(0),
    outputTokens: bigint("output_tokens", { mode: "number" }).notNull().default(0),
    costMicroUsd: bigint("cost_micro_usd", { mode: "number" }).default(0),
    createdAt: created(),
    startedAt: at("started_at"),
    endedAt: at("ended_at"),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("job_number").on(t.projectId, t.number),
    uniqueIndex("job_source")
      .on(t.projectId, t.sourceKind, t.sourceKey)
      .where(sql`${t.sourceKey} is not null`),

    index("job_queue")
      .on(t.organizationId, t.createdAt)
      .where(sql`${t.state} = 'queued'`),
    index("job_created").on(t.organizationId, t.createdAt.desc(), t.id.desc()),
    index("job_project_created").on(t.organizationId, t.projectId, t.createdAt.desc(), t.id.desc()),
    index("job_live")
      .on(t.organizationId, t.projectId)
      .where(sql`${t.state} in ('assigned','running','waiting')`),
    index("job_pending")
      .on(t.organizationId, t.createdAt.desc(), t.id.desc())
      .where(sql`${t.state} in ('queued','held','waiting')`),
    index("job_attention")
      .on(t.organizationId, t.requestedBy)
      .where(sql`${t.state} in ('failed','waiting')`),
    index("job_recent").on(t.organizationId, t.updatedAt),
  ],
);
export type AttemptReason =
  | "start"
  | "retry"
  | "recovery"
  | "follow_up"
  | "review"
  | "publish"
  | "answer";

/** One durable inbox and log cursor per upstream session. A null lease closes the binding. */
export const lictorySession = pgTable(
  "lictory_session",
  {
    organizationId: org(),
    connectionId: text("connection_id")
      .notNull()
      .references(() => connection.id),
    sessionId: text("session_id").notNull(),
    /** New with every claim. Lictory's own attempt number starts over when someone retries there. */
    grant: text("grant").notNull(),
    jobId: text("job_id").references(() => job.id),
    leaseId: text("lease_id").references(() => secret.id, { onDelete: "set null" }),
    expiresAt: at("expires_at").notNull(),
    gitId: text("git_id").references(() => secret.id, { onDelete: "set null" }),
    gitExpiresAt: at("git_expires_at"),
    eventBase: integer("event_base").notNull().default(0),
    acked: integer("acked").notNull().default(0),
    inputCursor: integer("input_cursor").notNull(),
    /** What the job had used before this claim: Lictory adds up its claims. */
    usedBefore: jsonb("used_before")
      .$type<{ inputTokens: number; outputTokens: number; costMicroUsd: number | null }>()
      .notNull()
      .default({ inputTokens: 0, outputTokens: 0, costMicroUsd: 0 }),
    /** Since when no machine has taken the job though nothing that ends by itself is in the way. */
    stuckSince: at("stuck_since"),
    /** On its way back to Lictory's queue, and why. */
    returned: jsonb("returned").$type<{ text: string; until: string | null } | null>(),
  },
  (t) => [
    primaryKey({ columns: [t.connectionId, t.sessionId] }),
    uniqueIndex("lictory_job").on(t.jobId),
  ],
);

export const attempt = pgTable(
  "attempt",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    jobId: text("job_id")
      .notNull()
      .references(() => job.id, { onDelete: "cascade" }),
    generation: integer("generation").notNull(),
    nodeId: text("machine_id")
      .notNull()
      .references(() => node.id),
    state: text("state").$type<AttemptState>().notNull().default("assigned"),
    reason: text("reason").$type<AttemptReason>().notNull(),
    /** The versions of the coding agents it runs with. */
    agents: jsonb("agents").$type<Partial<Record<CodingTool, string>>>().notNull().default({}),
    /** The plans it uses through its machine's own sign-ins. One attempt at a time has each. */
    plans: jsonb("plans").$type<string[]>().notNull().default([]),
    leaseHash: text("lease_hash").notNull(),
    leaseExpiresAt: at("lease_expires_at").notNull(),
    deadline: at("deadline").notNull(),
    /** The clock stands still from here: it waits for a person, or publishes. */
    clockStoppedAt: at("clock_stopped_at"),
    /** Its job was held or canceled. It may save what it has, and nothing else. */
    stopping: boolean("stopping").notNull().default(false),
    /** What its last model call failed with. Gone with the next one that works. */
    trouble: jsonb("trouble").$type<Wait | null>(),
    acceptedSeq: integer("accepted_seq").notNull().default(0),
    /** Inputs up to this sequence belonged to earlier attempts. */
    inputCursor: integer("input_cursor").notNull(),
    /** Messages up to this sequence are in its prompt. */
    prompted: integer("prompted").notNull(),
    /** Inputs up to this sequence have reached the engine. */
    inputAcked: integer("input_acked").notNull(),
    /** What became of its work on the host. Null: it did not get that far. */
    publication: text("publication").$type<Publication>(),
    startSha: text("start_sha"),
    headSha: text("head_sha"),
    cause: text("cause").$type<Cause>(),
    error: text("error"),
    startedAt: at("started_at"),
    endedAt: at("ended_at"),
    createdAt: created(),
  },
  (t) => [
    uniqueIndex("attempt_generation").on(t.jobId, t.generation),
    index("attempt_ended").on(t.organizationId, t.endedAt),
    index("attempt_kept")
      .on(t.organizationId, t.jobId)
      .where(sql`${t.publication}='kept'`),
    uniqueIndex("attempt_live")
      .on(t.jobId)
      .where(sql`${t.state} in ('assigned','running','waiting')`),
    index("attempt_machine_live")
      .on(t.nodeId)
      .where(sql`${t.state} in ('assigned','running','waiting')`),
    index("attempt_machine_ended").on(t.nodeId, t.endedAt),
  ],
);

/** A job's whole change, as its last checkpoint or its end left it. */
export const jobChange = pgTable("job_change", {
  jobId: text("job_id")
    .primaryKey()
    .references(() => job.id, { onDelete: "cascade" }),
  organizationId: org(),
  attemptId: text("attempt_id").notNull(),
  base: text("base").notNull(),
  head: text("head").notNull(),
  files: jsonb("files").$type<DiffFile[]>().notNull(),
  truncated: boolean("truncated").notNull(),
  /** For `git am`. */
  patch: text("patch"),
  updatedAt: at("updated_at").notNull().defaultNow(),
});

/** Commits the code host did not take. Gone when it has them. */
export const jobWork = pgTable("job_work", {
  jobId: text("job_id")
    .primaryKey()
    .references(() => job.id, { onDelete: "cascade" }),
  organizationId: org(),
  attemptId: text("attempt_id").notNull(),
  base: text("base").notNull(),
  head: text("head").notNull(),
  bundle: bytea("bundle").notNull(),
  createdAt: created(),
});

/** The agents' own files of their conversations at the last checkpoint, encrypted. Gone when the job is closed. */
export const jobSession = pgTable("job_session", {
  jobId: text("job_id")
    .primaryKey()
    .references(() => job.id, { onDelete: "cascade" }),
  organizationId: org(),
  attemptId: text("attempt_id").notNull(),
  /** Only the same agent can take it up. */
  agentId: text("agent_id").notNull(),
  /** People's input up to here is in it. */
  inputSeq: integer("input_seq").notNull(),
  archive: bytea("archive").notNull(),
  createdAt: created(),
});

/** What people sent along with a message, encrypted. */
export const jobFile = pgTable(
  "job_file",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    jobId: text("job_id")
      .notNull()
      .references(() => job.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    size: integer("size").notNull(),
    /** Of what an agent handed over: its machine may send it twice. Null: a person sent it. */
    digest: text("digest"),
    content: bytea("content").notNull(),
    createdAt: created(),
  },
  (t) => [index("job_file_job").on(t.jobId)],
);

export const jobEvent = pgTable(
  "job_event",
  {
    jobId: text("job_id")
      .notNull()
      .references(() => job.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    organizationId: org(),
    generation: integer("generation").notNull(),
    type: text("type").$type<JobEventType>().notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull(),
    at: at("at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.jobId, t.seq] })],
);

export const messageReceipt = pgTable(
  "message_receipt",
  {
    organizationId: org(),
    jobId: text("job_id")
      .notNull()
      .references(() => job.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    digest: text("digest").notNull(),
  },
  (t) => [primaryKey({ columns: [t.jobId, t.key] })],
);

export const jobInput = pgTable(
  "job_input",
  {
    jobId: text("job_id")
      .notNull()
      .references(() => job.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    organizationId: org(),
    kind: text("kind").$type<JobInput["kind"]>().notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull(),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: created(),
  },
  (t) => [primaryKey({ columns: [t.jobId, t.seq] })],
);

export const jobRequest = pgTable(
  "job_request",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    jobId: text("job_id")
      .notNull()
      .references(() => job.id, { onDelete: "cascade" }),
    generation: integer("generation").notNull(),
    /** The engine's own id, unique within the attempt. */
    externalId: text("external_id").notNull(),
    kind: text("kind").$type<"permission" | "question">().notNull(),
    title: text("title").notNull(),
    detail: text("detail"),
    action: jsonb("action"),
    options: jsonb("options").$type<{ id: string; label: string }[]>().notNull(),
    multiple: boolean("multiple").notNull().default(false),
    state: text("state").$type<RequestState>().notNull().default("open"),
    answer: jsonb("answer").$type<{
      decision: "approve" | "deny" | "answer";
      optionIds: string[];
      text: string | null;
    } | null>(),
    answeredBy: text("answered_by").references(() => user.id, { onDelete: "set null" }),
    /** Who answered in Lictory. */
    answeredName: text("answered_name"),
    answeredAt: at("answered_at"),
    /** Answered while no agent was there. The same question from the next attempt gets this answer once. */
    carried: boolean("carried").notNull().default(false),
    createdAt: created(),
  },
  (t) => [
    uniqueIndex("job_request_external").on(t.jobId, t.generation, t.externalId),
    index("job_request_open")
      .on(t.organizationId)
      .where(sql`${t.state} = 'open'`),
  ],
);

/** The pull request a job delivers. One per job, for the life of the job. */
export const change = pgTable(
  "change",
  {
    jobId: text("job_id")
      .primaryKey()
      .references(() => job.id, { onDelete: "cascade" }),
    organizationId: org(),
    projectId: text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    state: text("state").$type<ChangeState>().notNull().default("none"),
    branch: text("branch").notNull(),
    headSha: text("head_sha"),
    files: jsonb("files").$type<string[]>().notNull().default([]),
    number: integer("number"),
    url: text("url"),
    mergedAt: at("merged_at"),
    mergedSha: text("merged_sha"),
    publishedHeadSha: text("published_head_sha"),
    /** For a pull request people made: the users behind it, and what Shift's comment there says. */
    pull: jsonb("pull").$type<{
      authors: string[];
      said: string | null;
      /** It needs somebody, so it is a new comment: nobody is told of an edited one. */
      alert?: boolean;
      unknown?: { accounts: string[]; emails: string[] } | null;
    }>(),
    baseSha: text("base_sha"),
    mergeIssue: text("merge_issue"),
    reviewJobId: text("review_job_id"),
    queuedHeadSha: text("queued_head_sha"),
    /** The person or policy version a merge was asked under. */
    mergeRequestedBy: jsonb("merge_requested_by").$type<
      | { kind: "person"; userId: string }
      | { kind: "policy"; version: number; userId: string | null }
      | null
    >(),
    problem: text("problem"),
    observedAt: at("observed_at"),
    hostLease: text("host_lease"),
    hostLeaseUntil: at("host_lease_until"),
    mergeIntent: text("merge_intent"),
    repairs: jsonb("repairs").$type<string[]>().notNull().default([]),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("change_open")
      .on(t.organizationId, t.jobId)
      .where(sql`${t.state} = 'open'`),
    index("change_problem")
      .on(t.organizationId, t.jobId)
      .where(sql`${t.problem} is not null`),
    index("change_pr")
      .on(t.organizationId, t.number)
      .where(sql`${t.number} is not null`),
    uniqueIndex("change_number")
      .on(t.projectId, t.number)
      .where(sql`${t.number} is not null`),
  ],
);

/** What a trusted source said about one commit. Append-only; the newest per name counts, for the current head only. */
export const evidence = pgTable(
  "evidence",
  {
    id: text("id").primaryKey(),
    sequence: bigint("sequence", { mode: "number" }).generatedAlwaysAsIdentity(),
    tolerated: boolean("tolerated").notNull().default(false),
    feedbackId: text("feedback_id"),
    accountId: text("account_id"),
    retired: boolean("retired").notNull().default(false),
    organizationId: org(),
    jobId: text("job_id")
      .notNull()
      .references(() => job.id, { onDelete: "cascade" }),
    headSha: text("head_sha").notNull(),
    /** check: CI on the host. review: a person on the host. agent_review: the review agent. approval: a person in Shift. */
    kind: text("kind").$type<"check" | "review" | "agent_review" | "approval">().notNull(),
    name: text("name").notNull(),
    conclusion: text("conclusion").$type<"pending" | "success" | "failure" | "neutral">().notNull(),
    url: text("url"),
    detail: text("detail"),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    at: created(),
  },
  (t) => [index("evidence_head").on(t.jobId, t.headSha)],
);

// ------------------------------------------------------------- operations

/** Effects on other systems, written with the change that caused them and run by the worker. */
export const outbox = pgTable(
  "outbox",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    kind: text("kind").notNull(),
    /** The same effect is queued once. */
    key: text("key").notNull().unique(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    state: text("state")
      /** `dismissed`: it failed, and a person decided that it stays undone. */
      .$type<"queued" | "running" | "done" | "failed" | "dismissed">()
      .notNull()
      .default("queued"),
    attempts: integer("attempts").notNull().default(0),
    runAt: at("run_at").notNull().defaultNow(),
    leaseUntil: at("lease_until"),
    error: text("error"),
    createdAt: created(),
  },
  (t) => [
    index("outbox_due")
      .on(t.runAt)
      .where(sql`${t.state} in ('queued','running')`),
  ],
);

export const webhookDelivery = pgTable(
  "webhook_delivery",
  {
    organizationId: org(),
    connectionId: text("connection_id")
      .notNull()
      .references(() => connection.id, { onDelete: "cascade" }),
    deliveryId: text("delivery_id").notNull(),
    receivedAt: created(),
  },
  (t) => [primaryKey({ columns: [t.connectionId, t.deliveryId] })],
);

/** Who did what, append-only: a trigger refuses changes, except that the names of someone who left can go. */
export const auditEntry = pgTable(
  "audit_entry",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    organizationId: text("organization_id").notNull(),
    actor: jsonb("actor")
      .$type<{ kind: "person" | "service" | "system" | "machine"; id: string; tokenId?: string }>()
      .notNull(),
    action: text("action").notNull(),
    target: jsonb("target").$type<{ kind: string; id: string }>().notNull(),
    outcome: text("outcome").$type<"done" | "refused" | "failed">().notNull().default("done"),
    data: jsonb("data").$type<Record<string, unknown>>().notNull(),
    /** Null: erased. The entry's hash covers `names_digest`, so the chain holds without them. */
    names: jsonb("names").$type<{ actor: string; target: string | null } | null>(),
    namesDigest: text("names_digest").notNull().default(""),
    at: created(),
  },
  (t) => [
    index("audit_org").on(t.organizationId, t.id),
    index("audit_target").on(t.organizationId, sql`(${t.target}->>'id')`),
  ],
);
/** Each entry's hash over the entry and the hash before it, in the order of commits. Written by a trigger. */
export const auditSeal = pgTable(
  "audit_seal",
  {
    organizationId: text("organization_id").notNull(),
    seq: bigint("seq", { mode: "number" }).notNull(),
    entryId: bigint("entry_id", { mode: "number" }).notNull().unique(),
    hash: text("hash").notNull(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.seq] })],
);

/** A model connection or code host that keeps failing. Without a row it works. */
export const breaker = pgTable(
  "breaker",
  {
    organizationId: org(),
    kind: text("kind").$type<"model" | "host">().notNull(),
    /** The connection's id, or the project's for a repository without one. */
    key: text("key").notNull(),
    cause: text("cause").$type<Cause>().notNull(),
    text: text("text").notNull(),
    since: at("since").notNull(),
    failures: integer("failures").notNull(),
    /** Nothing uses it before this time. Null: it failed, but not often enough. */
    until: at("until"),
    /** The one job that finds out whether it works again. */
    probeJobId: text("probe_job_id"),
    probeUntil: at("probe_until"),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.kind, t.key] })],
);

export const workerPass = pgTable("worker_pass", {
  id: text("id").primaryKey(),
  at: at("at").notNull().defaultNow(),
});

export const usageTotal = pgTable("usage_total", {
  organizationId: org(),
  projectId: text("project_id").notNull(),
  day: date("day", { mode: "string" }).notNull(),
  agentId: text("agent_id").notNull(),
  requestedBy: text("requested_by"),
  model: text("model"),
  inputTokens: bigint("input_tokens", { mode: "number" }).notNull(),
  cachedInputTokens: bigint("cached_input_tokens", { mode: "number" }).notNull(),
  cacheWriteTokens: bigint("cache_write_tokens", { mode: "number" }).notNull(),
  outputTokens: bigint("output_tokens", { mode: "number" }).notNull(),
  costMicroUsd: bigint("cost_micro_usd", { mode: "number" }).notNull(),
  calls: integer("calls").notNull(),
  unpriced: integer("unpriced").notNull(),
  estimated: integer("estimated").notNull(),
  unpricedMicroUsd: bigint("unpriced_micro_usd", { mode: "number" }).notNull().default(0),
});

export const notification = pgTable(
  "notification",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    /** Only personal destinations belong to a user. */
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => project.id, { onDelete: "cascade" }),
    method: text("method").$type<Method>().notNull(),
    fingerprint: text("fingerprint").notNull().unique(),
    secretId: text("secret_id")
      .notNull()
      .references(() => secret.id),
    preferences: jsonb("preferences").$type<Preferences>().notNull(),
    seen: jsonb("seen").$type<Seen>().notNull().default({ keys: [], open: {} }),
    since: at("since").notNull().defaultNow(),
    reportDay: text("report_day"),
    deliveredAt: at("delivered_at"),
    problem: text("problem"),
    runAt: at("run_at").notNull().defaultNow(),
    createdAt: created(),
  },
  (t) => [index("notification_org").on(t.organizationId), index("notification_due").on(t.runAt)],
);
