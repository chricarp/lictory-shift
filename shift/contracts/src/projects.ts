import { z } from "zod";
import { hostRule } from "./network.ts";

/** Increasing minimums. Only a project that explicitly chooses Shift can merge automatically. */
export const mergePolicies = ["shift", "person", "second"] as const;
export const mergePolicy = z.enum(mergePolicies);
export type MergePolicy = z.infer<typeof mergePolicy>;

export const projectPolicy = z.object({
  mergeBy: mergePolicy.default("person"),
  maxConcurrentJobs: z.number().int().min(1).max(100).default(3),
  /** Check names that must report success on the head commit. */
  requiredChecks: z.array(z.string().min(1).max(200)).max(50).default([]),
  /** Which agent reviews each head commit. */
  reviewAgentId: z.string().nullable().default(null),
  mergeMethod: z.enum(["merge", "squash", "rebase"]).default("merge"),
  repairDefaultBranch: z.boolean().default(false),
  /** Whether what failed there runs once more before an agent starts. Never where that could deploy. */
  rerunDefaultBranch: z.boolean().default(true),
  /** How often red checks or requested changes send the agent back by itself. */
  maxFollowUps: z.number().int().min(0).max(10).default(3),
  /**
   * Paths whose change always needs a person, even under automatic merge. Globs. By default what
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
  /** Hosts jobs may reach besides the hub, within what their machine allows. Null: all the machine allows. */
  allowedHosts: z.array(hostRule).max(200).nullable().default(null),
  /** The only model connections this project's code may go to. Null: every one of the organization. */
  modelConnections: z.array(z.string().max(128)).max(200).nullable().default(null),
  /** Whether people may work here with their own subscriptions and keys. */
  personalConnections: z.boolean().default(false),
  intake: z
    .object({
      enabled: z.boolean().default(false),
      /** Issues carrying one of these labels, applied by someone on the host with write access. */
      agents: z.record(z.string().max(100), z.string().max(128)).optional(),
      labels: z.array(z.string().min(1).max(100)).max(20).default([]),
    })
    .default({ enabled: false, labels: [] }),
  /** Pull requests carrying this label, under the same rule, are repaired. Null: none is. */
  repairLabel: z.string().trim().min(1).max(100).nullable().default(null),
});
export type ProjectPolicy = z.infer<typeof projectPolicy>;

/**
 * How the default branch stands in one workflow. `rerunning`: it failed, and what failed runs once
 * more. `flaky`: the same commit fails and passes. `outside`: broken, but not in this repository.
 */
export const branchStates = ["passed", "rerunning", "flaky", "repairing", "outside"] as const;
type Flake = { url: string; at: string; failed: string[] };
/** The newest finished run of a workflow on the default branch, and what Shift did about it. */
export type BranchRun = {
  name: string;
  id: number;
  revision: number;
  head: string;
  url: string;
  at: string;
  state: (typeof branchStates)[number];
  /** The jobs that failed, with their tests where the host names them. */
  failed: string[];
  /** Why it is `outside`, in the host's own word. */
  reason: string | null;
  /** The job of this stretch of failures, also when it is over. */
  jobId: string | null;
  /** The one rerun of a commit. Unsent: nobody knows yet whether the host got it. */
  rerun: { head: string; at: string; answer: "sent" | "refused" | null } | null;
  /** A run after it that somebody or the host stopped. */
  canceled: { url: string; at: string } | null;
  /** Proven flakes, the newest first. */
  flakes: Flake[];
  /** The repair before this stretch. While its change is open, the same failure needs no other. */
  repair: { jobId: string; failed: string[] } | null;
};

export const projectInput = z.object({
  name: z.string().trim().min(1).max(80),
  /** Short uppercase key used in job names: PAY-12. */
  key: z.string().regex(/^[A-Z][A-Z0-9]{1,9}$/),
  /** Left out: what the organization chose for new projects. */
  visibility: z.enum(["organization", "private"]).optional(),
  repository: z.object({
    connectionId: z.string().nullable(),
    /** owner/name on the host. */
    fullName: z.string().min(1).max(300),
    cloneUrl: z.string().min(1).max(500),
    /** Left out: the one the repository calls its default. */
    defaultBranch: z.string().min(1).max(250).optional(),
  }),
  defaultAgentId: z.string().nullable().default(null),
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
  agentId: z.string().nullable().default(null),
  /** Five-field cron, read in `timeZone`. */
  cron: z.string().min(9).max(100),
  timeZone: z.string().min(1).max(60).default("UTC"),
  enabled: z.boolean().default(true),
});
