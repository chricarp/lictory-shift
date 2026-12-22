import { z } from "zod";
import type { budgetInput } from "./projects.ts";

export const usageGroups = ["day", "project", "profile", "person", "model"] as const;
export type UsageGroup = (typeof usageGroups)[number];

/** Whole UTC days, both included. Without them the last 30. */
export const usageQuery = z.object({
  group: z.enum(usageGroups).default("day"),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  projectId: z.string().optional(),
  /** Only work the caller started. Without the right to read everyone's it is always so. */
  mine: z.stringbool().default(false),
});

export type UsageTotals = {
  /** All input, with what was read from and written to a cache. */
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  /** What is known. Null: no price is known for any of it. */
  costMicroUsd: number | null;
  calls: number;
  /** Calls whose cost is unknown and not in `costMicroUsd`. */
  unpriced: number;
  /** Calls that broke off before the provider said what they used. */
  estimated: number;
};
export type UsageReport = {
  from: string;
  to: string;
  group: UsageGroup;
  /** `label: null`: something the caller may not see, or work without one. */
  groups: (UsageTotals & { key: string | null; label: string | null })[];
  total: UsageTotals;
};

export type BudgetView = z.output<typeof budgetInput> & {
  id: string;
  project: { id: string; name: string | null } | null;
  spentMicroUsd: number;
  spentTokens: number;
  /** Nothing starts and no model answers until `resetsAt`, or until the limit is raised. */
  spent: boolean;
  resetsAt: string;
  /** Profiles that cannot run under this cost limit because a price is unknown. */
  unpricedProfiles: string[];
};
