import { z } from "zod";
import { hostRule } from "./network.ts";

/** The same three words Lictory uses, with the same meaning. */
export const autonomyLevels = ["assist", "build", "autopilot"] as const;
export type AutonomyLevel = (typeof autonomyLevels)[number];

export const projectPolicy = z.object({
  /**
   * assist: a person starts every job. build: matching intake starts jobs; people merge.
   * autopilot: as build, and Shift merges when every gate passes on the current commit.
   */
  autonomy: z.enum(autonomyLevels).default("assist"),
  maxConcurrentJobs: z.number().int().min(1).max(100).default(3),
  /** Check names that must report success on the head commit. */
  requiredChecks: z.array(z.string().min(1).max(200)).max(50).default([]),
  /** A person must approve the head commit before a merge, on the host or in Shift. */
  requireHumanReview: z.boolean().default(true),
  /** If omitted, require an independent approver when two people can merge. */
  fourEyes: z.boolean().optional(),
  /** A second agent reviews each head commit with this profile. */
  reviewProfileId: z.string().nullable().default(null),
  mergeMethod: z.enum(["merge", "squash", "rebase"]).default("merge"),
  /** How often red checks or requested changes send the agent back by itself. */
  maxFollowUps: z.number().int().min(0).max(10).default(3),
  /**
   * Paths whose change always needs a person, whatever the autonomy level. Globs. By default what
   * makes the proof: the pipeline, and the files a reviewing agent takes instructions from.
   */
  protectedPaths: z
    .array(z.string().min(1).max(300))
    .max(50)
    .default([
      ".github/**",
      ".gitlab-ci.yml",
      ".gitlab/**",
      "**/AGENTS.md",
      "**/CLAUDE.md",
      "**/GEMINI.md",
      "**/.claude/**",
      "**/.codex/**",
      ".mcp.json",
      "opencode.json",
    ]),
  /** Hosts jobs may reach besides the hub, within what their node allows. Null: all the node allows. */
  allowedHosts: z.array(hostRule).max(200).nullable().default(null),
  /** The only model connections this project's code may go to. Null: every one of the organization. */
  modelConnections: z.array(z.string().max(128)).max(200).nullable().default(null),
  /** Whether people may work here with their own subscriptions and keys. */
  personalConnections: z.boolean().default(false),
  intake: z
    .object({
      /** Issues carrying one of these labels, applied by someone on the host with write access. */
      agents: z.record(z.string().max(100), z.string().max(128)).optional(),
      labels: z.array(z.string().min(1).max(100)).max(20).default([]),
    })
    .default({ labels: [] }),
});
export type ProjectPolicy = z.infer<typeof projectPolicy>;

export const projectInput = z.object({
  name: z.string().trim().min(1).max(80),
  /** Short uppercase key used in job names: PAY-12. */
  key: z.string().regex(/^[A-Z][A-Z0-9]{1,9}$/),
  visibility: z.enum(["organization", "private"]).default("organization"),
  repository: z.object({
    connectionId: z.string().nullable(),
    /** owner/name on the host. */
    fullName: z.string().min(1).max(300),
    cloneUrl: z.string().min(1).max(500),
    defaultBranch: z.string().min(1).max(250).default("main"),
  }),
  defaultProfileId: z.string().nullable().default(null),
  /** Standing instructions every job of the project starts with. */
  instructions: z.string().max(20_000).default(""),
  setupCommand: z.string().max(4000).nullable().default(null),
  policy: projectPolicy.default(projectPolicy.parse({})),
});
export type ProjectInput = z.infer<typeof projectInput>;

export const budgetInput = z.object({
  /** Null: the whole organization. */
  projectId: z.string().nullable(),
  period: z.enum(["day", "month"]),
  limitMicroUsd: z.number().int().positive().nullable(),
  limitTokens: z.number().int().positive().nullable(),
});

export const scheduleInput = z.object({
  projectId: z.string(),
  title: z.string().trim().min(1).max(200),
  task: z.string().trim().min(1).max(50_000),
  profileId: z.string().nullable().default(null),
  /** Five-field cron, read in `timeZone`. */
  cron: z.string().min(9).max(100),
  timeZone: z.string().min(1).max(60).default("UTC"),
  enabled: z.boolean().default(true),
});
