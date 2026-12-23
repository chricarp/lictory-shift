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
const repositories = z.array(repositoryRule).max(200);
/** What takes work from Lictory: nothing that is not on it. */
export const lictoryRepositories = z.object({ repositories });

/** Asks who a token is from, without using it. */
export const checkLictory = enrollment.extend({ url: z.url().max(500) });
export const connectLictory = checkLictory.extend({ repositories });
export const checkedLictory = z.object({
  organizationName: z.string(),
  /** Those its projects are linked to, as rules. */
  repositories,
});

/** Hands one of Shift's own projects over to Lictory. Taking its address off the list takes it back. */
export const lictoryProject = z.object({ projectId: z.string().min(1) });

export const lictoryConnection = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string(),
  runnerId: z.string(),
  runnerName: z.string(),
  organizationId: z.string(),
  organizationName: z.string(),
  health: z.enum(["connecting", "online", "offline", "disconnected"]),
  lastSeenAt: z.iso.datetime().nullable(),
  problem: z.string().nullable(),
  /** The list, and what a rule for all of an owner's let in. */
  repositories: z.array(
    z.object({
      address: z.string(),
      listed: z.boolean(),
      project: z
        .object({
          id: z.string(),
          name: z.string(),
          /** False: Shift's own. It takes no work from Lictory until it is handed over. */
          managed: z.boolean(),
          /** Has jobs that did not end, so it cannot be handed over yet. */
          busy: z.boolean(),
        })
        .nullable(),
    }),
  ),
  /** What Lictory can choose from, and what keeps each from starting work now. */
  agents: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      harness: z.string(),
      model: z.string().nullable(),
      wait: z.object({ text: z.string(), until: z.string().nullable() }).nullable(),
    }),
  ),
});
export type LictoryConnection = z.output<typeof lictoryConnection>;
