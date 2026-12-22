import type { UsageGroup, UsageReport, UsageTotals } from "@lictory/shift-contracts/usage";
import { usageQuery } from "@lictory/shift-contracts/usage";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { z } from "zod";
import type { Transaction } from "../db/client.ts";
import { user } from "../db/auth-schema.ts";
import { job, profile, project, usageDay, usageRecord } from "../db/schema.ts";
import { can, readableProjects, type Principal } from "./access.ts";
import { ShiftError, type Hub } from "./core.ts";

export type Spent = {
  /** All input, with what was read from and written to a cache. */
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** Null: unknown. */
  costMicroUsd: number | null;
};

/**
 * Adds to a job's totals and to what budgets count, in the transaction that writes the usage record.
 * `atMostMicroUsd` is what a budget counts for a cost nobody knows.
 */
export async function addUsage(
  tx: Transaction,
  of: { organizationId: string; projectId: string; jobId: string },
  spent: Spent,
  atMostMicroUsd = 0,
): Promise<void> {
  const cost = spent.costMicroUsd;
  await tx
    .update(job)
    .set({
      inputTokens: sql`${job.inputTokens} + ${spent.inputTokens}`,
      cachedInputTokens: sql`${job.cachedInputTokens} + ${spent.cachedInputTokens}`,
      outputTokens: sql`${job.outputTokens} + ${spent.outputTokens}`,
      // One unknown cost makes the sum unknown, and it stays so.
      costMicroUsd: cost === null ? null : sql`${job.costMicroUsd} + ${cost}`,
    })
    .where(and(eq(job.id, of.jobId), eq(job.organizationId, of.organizationId)));
  const tokens = spent.inputTokens + spent.outputTokens;
  const microUsd = cost ?? atMostMicroUsd;
  await tx
    .insert(usageDay)
    .values({
      organizationId: of.organizationId,
      projectId: of.projectId,
      day: sql`(now() at time zone 'utc')::date`,
      tokens,
      microUsd,
    })
    .onConflictDoUpdate({
      target: [usageDay.organizationId, usageDay.day, usageDay.projectId],
      set: {
        tokens: sql`${usageDay.tokens} + ${tokens}`,
        microUsd: sql`${usageDay.microUsd} + ${microUsd}`,
      },
    });
}

const DAY = 86_400_000;
const day = (at: number) => new Date(at).toISOString().slice(0, 10);

export async function readUsage(
  hub: Hub,
  principal: Principal,
  raw: z.input<typeof usageQuery> = {},
): Promise<UsageReport> {
  const query = usageQuery.parse(raw);
  const everyone = can(principal, "readUsage") && !query.mine;
  if (!everyone && principal.kind !== "person")
    throw new ShiftError("forbidden", "A service account has no usage of its own to read.");
  if (principal.token && !principal.token.scopes.includes("jobs:read"))
    throw new ShiftError("forbidden", "This token needs the scope jobs:read to read usage.");
  const to = query.to ?? day(Date.now());
  const from = query.from ?? day(Date.parse(to) - 29 * DAY);
  if (from > to || Date.parse(to) - Date.parse(from) > 366 * DAY)
    throw new ShiftError("invalid", "Choose a range of at most a year that ends after it starts.");

  // The names a person may read. Without them a group keeps its numbers and loses its name.
  const names = new Map(
    (
      await hub.db
        .select({ id: project.id, name: project.name })
        .from(project)
        .where(readableProjects(principal))
    ).map((p) => [p.id, p.name]),
  );
  if (query.projectId && !everyone && !names.has(query.projectId))
    return report(from, to, query.group, []);
  const keys: Record<UsageGroup, SQL<string | null>> = {
    day: sql`to_char(${usageRecord.at} at time zone 'utc', 'YYYY-MM-DD')`,
    project: sql`${usageRecord.projectId}`,
    profile: sql`${job.profileId}`,
    person: sql`${job.requestedBy}`,
    model: sql`${usageRecord.model}`,
  };
  const labels: Record<UsageGroup, SQL<string | null>> = {
    day: sql`null::text`,
    project: sql`null::text`,
    profile: sql`max(${profile.name})`,
    person: sql`max(${user.name})`,
    model: sql`null::text`,
  };
  const sum = (column: AnyPgColumn) => sql<number>`coalesce(sum(${column}), 0)`.mapWith(Number);
  const rows = await hub.db
    .select({
      key: keys[query.group],
      label: labels[query.group],
      inputTokens: sum(usageRecord.inputTokens),
      cachedInputTokens: sum(usageRecord.cachedInputTokens),
      cacheWriteTokens: sum(usageRecord.cacheWriteTokens),
      outputTokens: sum(usageRecord.outputTokens),
      costMicroUsd: sql<string | null>`sum(${usageRecord.costMicroUsd})`,
      calls: sql<number>`count(*)::int`,
      unpriced: sql<number>`(count(*) filter (where ${usageRecord.costMicroUsd} is null))::int`,
      estimated: sql<number>`(count(*) filter (where ${usageRecord.estimated}))::int`,
    })
    .from(usageRecord)
    .leftJoin(
      job,
      and(eq(job.id, usageRecord.jobId), eq(job.organizationId, principal.organizationId)),
    )
    .leftJoin(
      profile,
      and(eq(profile.id, job.profileId), eq(profile.organizationId, principal.organizationId)),
    )
    .leftJoin(user, eq(user.id, job.requestedBy))
    .where(
      and(
        eq(usageRecord.organizationId, principal.organizationId),
        sql`${usageRecord.at} >= (${from}::date)::timestamp at time zone 'utc'`,
        sql`${usageRecord.at} < (${to}::date + 1)::timestamp at time zone 'utc'`,
        query.projectId ? eq(usageRecord.projectId, query.projectId) : undefined,
        everyone
          ? undefined
          : eq(job.requestedBy, principal.kind === "person" ? principal.userId : ""),
        principal.token?.projectIds
          ? inArray(usageRecord.projectId, ["", ...principal.token.projectIds])
          : undefined,
      ),
    )
    .groupBy(sql`1`)
    .orderBy(query.group === "day" ? sql`1` : sql`7 desc nulls last, 6 desc`)
    .limit(1000);
  return report(
    from,
    to,
    query.group,
    rows.map((row) => ({
      ...row,
      costMicroUsd: row.costMicroUsd === null ? null : Number(row.costMicroUsd),
      label:
        query.group === "project"
          ? (names.get(row.key ?? "") ?? null)
          : query.group === "day" || query.group === "model"
            ? row.key
            : row.label,
    })),
  );
}

function report(
  from: string,
  to: string,
  group: UsageGroup,
  groups: UsageReport["groups"],
): UsageReport {
  const total: UsageTotals = {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    costMicroUsd: null,
    calls: 0,
    unpriced: 0,
    estimated: 0,
  };
  for (const row of groups) {
    for (const key of [
      "inputTokens",
      "cachedInputTokens",
      "cacheWriteTokens",
      "outputTokens",
      "calls",
      "unpriced",
      "estimated",
    ] as const)
      total[key] += row[key];
    if (row.costMicroUsd !== null)
      total.costMicroUsd = (total.costMicroUsd ?? 0) + row.costMicroUsd;
  }
  return { from, to, group, groups, total };
}
