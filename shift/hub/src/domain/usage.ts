import type { UsageGroup, UsageReport, UsageTotals } from "@lictory/shift-contracts/usage";
import { usageQuery } from "@lictory/shift-contracts/usage";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { z } from "zod";
import type { Transaction } from "../db/client.ts";
import { user } from "../db/auth-schema.ts";
import { change, job, profile, project, usageDay, usageTotal } from "../db/schema.ts";
import { can, readableProjects, type Principal } from "./access.ts";
import { writer, ShiftError, type Hub } from "./core.ts";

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
  await writer(tx, of.organizationId).notify("usage", of.jobId, of.projectId);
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
    day: sql`${usageTotal.day}::text`,
    project: sql`${usageTotal.projectId}`,
    profile: sql`${usageTotal.profileId}`,
    person: sql`${usageTotal.requestedBy}`,
    model: sql`${usageTotal.model}`,
  };
  const labels: Record<UsageGroup, SQL<string | null>> = {
    day: sql`null::text`,
    project: sql`null::text`,
    profile: sql`max(${profile.name})`,
    person: sql`coalesce(max(${user.name}), (select l.requester->>'name' from job l
      where l.organization_id=${principal.organizationId} and 'lictory:'||(l.requester->>'id')=${usageTotal.requestedBy}
      order by l.created_at desc limit 1))`,
    model: sql`null::text`,
  };
  const sum = (column: AnyPgColumn) => sql<number>`coalesce(sum(${column}), 0)`.mapWith(Number);
  const rows = await hub.db
    .select({
      key: keys[query.group],
      label: labels[query.group],
      inputTokens: sum(usageTotal.inputTokens),
      cachedInputTokens: sum(usageTotal.cachedInputTokens),
      cacheWriteTokens: sum(usageTotal.cacheWriteTokens),
      outputTokens: sum(usageTotal.outputTokens),
      costMicroUsd: sql<
        string | null
      >`case when sum(${usageTotal.calls})>sum(${usageTotal.unpriced}) then sum(${usageTotal.costMicroUsd}) end`,
      calls: sum(usageTotal.calls),
      unpriced: sum(usageTotal.unpriced),
      estimated: sum(usageTotal.estimated),
    })
    .from(usageTotal)
    .leftJoin(
      profile,
      and(
        eq(profile.id, usageTotal.profileId),
        eq(profile.organizationId, principal.organizationId),
      ),
    )
    .leftJoin(user, eq(user.id, usageTotal.requestedBy))
    .where(
      and(
        eq(usageTotal.organizationId, principal.organizationId),
        sql`${usageTotal.day} between ${from}::date and ${to}::date and ${usageTotal.calls} > 0`,
        everyone ? undefined : inArray(usageTotal.projectId, [...names.keys()]),
        query.projectId ? eq(usageTotal.projectId, query.projectId) : undefined,
        everyone
          ? undefined
          : eq(usageTotal.requestedBy, principal.kind === "person" ? principal.userId : ""),
        principal.token?.projectIds
          ? inArray(usageTotal.projectId, ["", ...principal.token.projectIds])
          : undefined,
      ),
    )
    .groupBy(query.group === "person" ? usageTotal.requestedBy : sql`1`)
    .orderBy(query.group === "day" ? sql`1` : sql`7 desc nulls last, 6 desc`);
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

/** Starts, observed merges and spend are independent events in the same UTC window. */
export async function outcomes(hub: Hub, p: Principal, query: z.input<typeof usageQuery>) {
  const { from, to, groups } = await readUsage(hub, p, { ...query, group: "project" });
  const mine = !can(p, "readUsage") || usageQuery.parse(query).mine;
  const within = (time: AnyPgColumn) =>
    sql`${time} >= ${from}::date::timestamp at time zone 'utc' and ${time} < (${to}::date+1)::timestamp at time zone 'utc'`;
  const jobs = sql<number>`count(*) filter (where ${within(job.createdAt)})::int`;
  const merged = sql<number>`count(*) filter (where ${within(change.mergedAt)})::int`;
  const its = and(
    eq(job.organizationId, p.organizationId),
    eq(job.projectId, project.id),
    mine ? eq(job.requestedBy, p.kind === "person" ? p.userId : "") : undefined,
  );
  const theirs = and(eq(change.organizationId, p.organizationId), eq(change.jobId, job.id));
  const where = and(
    readableProjects(p),
    query.projectId ? eq(project.id, query.projectId) : undefined,
  );
  const asked = sql<
    string | null
  >`coalesce(${job.requestedBy}, 'lictory:'||(${job.requester}->>'id'))`;
  const [rows, people] = await Promise.all([
    hub.db
      .select({ projectId: project.id, name: project.name, jobs, merged })
      .from(project)
      .leftJoin(job, its)
      .leftJoin(change, theirs)
      .where(where)
      .groupBy(project.id),
    hub.db
      .select({ userId: asked, jobs, merged })
      .from(project)
      .innerJoin(job, its)
      .leftJoin(change, theirs)
      .where(where)
      .groupBy(sql`1`),
  ]);
  return {
    from,
    to,
    projects: rows.map((r) => {
      const spent = groups.find((g) => g.key === r.projectId);
      return { ...r, costMicroUsd: spent ? spent.costMicroUsd : 0, unpriced: spent?.unpriced ?? 0 };
    }),
    /** Null: started by a system, not a person. */
    people,
  };
}
