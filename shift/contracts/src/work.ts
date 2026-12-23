import { z } from "zod";

// What an agent made: how much of it the code host has, and the change itself.

const sha = z.string().regex(/^[0-9a-f]{40,64}$/);

/**
 * What became of an attempt's work on the host. `emptied`: a change that was there before is taken
 * back, so its old head must not merge. `kept`: the host did not take it and the hub or node has it.
 */
export const publications = ["updated", "unchanged", "emptied", "none", "kept"] as const;
export type Publication = (typeof publications)[number];
/** Its newest work is what the host shows, so what the host proves is proof of it. */
export const isPublished = (publication: Publication | null) =>
  publication !== "emptied" && publication !== "kept";

export const diffLimits = { files: 3000, fileBytes: 200_000, totalBytes: 3_000_000 } as const;
export const diffFile = z.object({
  path: z.string(),
  previousPath: z.string().optional(),
  status: z.enum(["added", "modified", "deleted", "renamed"]),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  /** Null: too large to show, or binary. */
  patch: z.string().nullable(),
  binary: z.literal(true).optional(),
  /** On a pull request of people: the agent changed this file too. */
  byAgent: z.literal(true).optional(),
});
export type DiffFile = z.infer<typeof diffFile>;

/** The whole change of a job, from where it left its base branch. */
export const jobDiff = z.object({
  base: sha.nullable(),
  head: sha.nullable(),
  attemptId: z.string().nullable(),
  /** The agent still works on it: this is its last checkpoint. */
  live: z.boolean(),
  files: z.array(diffFile),
  /** Something is missing here: a file without its patch, or files beyond the limit. */
  truncated: z.boolean(),
  /** The changed files that always need a person under the project's policy. */
  protected: z.array(z.string()),
});
export type JobDiff = z.infer<typeof jobDiff>;
