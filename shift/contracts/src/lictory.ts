import { z } from "zod";

export const enrollment = z.object({
  token: z.string().trim().min(1).max(200),
});

/** `github.com/acme/web`, or `github.com/acme/*` for everything below it. An address may be pasted. */
const repositoryRule = z
  .string()
  .trim()
  .toLowerCase()
  .transform((s) =>
    s
      .replace(/^[a-z+]+:\/\//, "")
      .replace(/^[^@/]*@/, "")
      .replace(/^([^/:]+):(?!\d+\/)/, "$1/")
      .replace(/\/+$/, "")
      .replace(/\.git$/, ""),
  )
  .pipe(
    z
      .string()
      .max(300)
      .regex(
        /^[\w.-]+(?::\d{1,5})?(?:\/[\w.~-]+)*\/(?:[\w.~-]+|\*)$/,
        "Write a repository as github.com/owner/name, or github.com/owner/* for all of an owner's.",
      ),
  );
/** Null: every repository Lictory sends work for. */
const repositories = z.array(repositoryRule).max(200).nullable();

export const connectLictory = enrollment.extend({
  name: z.string().trim().min(1).max(80).default("Lictory Shift"),
  url: z.url().max(500),
  repositories: repositories.default(null),
});
export const lictoryRepositories = z.object({ repositories });

export const lictoryProject = z.object({
  projectId: z.string().min(1),
  /** Hand the project over to Lictory, or take it back. */
  managed: z.boolean(),
});

export const lictoryConnection = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string(),
  runnerId: z.string(),
  runnerName: z.string(),
  organizationId: z.string(),
  /** Null: that server does not say it. */
  organizationName: z.string().nullable(),
  health: z.enum(["connecting", "online", "offline", "disconnected"]),
  lastSeenAt: z.iso.datetime().nullable(),
  problem: z.string().nullable(),
  repositories,
  /** What Lictory can choose from, and what keeps each from starting work now. */
  agents: z.array(
    z.object({
      name: z.string(),
      harness: z.string(),
      model: z.string(),
      wait: z.object({ text: z.string(), until: z.string().nullable() }).nullable(),
    }),
  ),
  projects: z.array(z.object({ id: z.string(), name: z.string(), repository: z.string() })),
});
export type LictoryConnection = z.output<typeof lictoryConnection>;
