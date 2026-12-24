import { budgetInput, pastGateway } from "@lictory/shift-contracts";
import { priceOf } from "@lictory/shift-contracts/prices";
import type { BudgetView } from "@lictory/shift-contracts/usage";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { z } from "zod";
import type { Executor } from "../db/client.ts";
import {
  budget,
  modelCall,
  modelConnection,
  agent,
  project,
  usageRecord,
  usageTotal,
} from "../db/schema.ts";
import {
  actor,
  can,
  readableProjects,
  refresh,
  requireCan,
  requireProject,
  type Principal,
} from "./access.ts";
import { addUsage } from "./usage.ts";
import { newId, notFound, ShiftError, write, type Hub, type Write, own } from "./core.ts";

type Budget = typeof budget.$inferSelect;
type Chosen = {
  agent: typeof agent.$inferSelect;
  connection: typeof modelConnection.$inferSelect | null;
};
type Spend = {
  budget: Budget;
  tokens: number;
  microUsd: number;
  heldTokens: number;
  heldMicroUsd: number;
};

const start = sql`date_trunc(${budget.period}, now() at time zone 'utc')`;
const dollars = (microUsd: number) =>
  `$${(microUsd / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
const appliesTo = (organizationId: string, projectId: string) =>
  and(
    eq(budget.organizationId, organizationId),
    or(isNull(budget.projectId), eq(budget.projectId, projectId)),
  );

/** What each budget has used since its UTC day or month began, and what calls in flight still hold. */
async function spending(tx: Executor, where: ReturnType<typeof and>): Promise<Spend[]> {
  const inScope = (column: typeof usageTotal.projectId | typeof modelCall.projectId) =>
    sql`(${budget.projectId} is null or ${column} = ${budget.projectId})`;
  const used = tx
    .select({
      tokens:
        sql<number>`coalesce(sum(${usageTotal.inputTokens}+${usageTotal.outputTokens}), 0)`.as(
          "used_tokens",
        ),
      microUsd:
        sql<number>`coalesce(sum(${usageTotal.costMicroUsd}+${usageTotal.unpricedMicroUsd}), 0)`.as(
          "used_micro_usd",
        ),
    })
    .from(usageTotal)
    .where(
      and(
        eq(usageTotal.organizationId, budget.organizationId),
        sql`${usageTotal.day} >= ${start}::date`,
        inScope(usageTotal.projectId),
      ),
    )
    .as("used");
  const held = tx
    .select({
      tokens: sql<number>`coalesce(sum(${modelCall.tokens}), 0)`.as("held_tokens"),
      microUsd: sql<number>`coalesce(sum(${modelCall.microUsd}), 0)`.as("held_micro_usd"),
    })
    .from(modelCall)
    .where(
      and(
        eq(modelCall.organizationId, budget.organizationId),
        sql`${modelCall.expiresAt} > now()`,
        inScope(modelCall.projectId),
      ),
    )
    .as("held");
  const rows = await tx
    .select({
      budget,
      tokens: used.tokens,
      microUsd: used.microUsd,
      heldTokens: held.tokens,
      heldMicroUsd: held.microUsd,
    })
    .from(budget)
    .innerJoinLateral(used, sql`true`)
    .innerJoinLateral(held, sql`true`)
    .where(where)
    .orderBy(asc(budget.createdAt), asc(budget.id));
  return rows.map((r) => ({
    budget: r.budget,
    tokens: Number(r.tokens),
    microUsd: Number(r.microUsd),
    heldTokens: Number(r.heldTokens),
    heldMicroUsd: Number(r.heldMicroUsd),
  }));
}
const reached = (s: Spend, held = false) =>
  (s.budget.limitTokens !== null && s.tokens + (held ? s.heldTokens : 0) >= s.budget.limitTokens) ||
  (s.budget.limitMicroUsd !== null &&
    s.microUsd + (held ? s.heldMicroUsd : 0) >= s.budget.limitMicroUsd);

function spentText({ budget: b, tokens }: Spend): string {
  const limit =
    b.limitTokens !== null && tokens >= b.limitTokens
      ? `${b.limitTokens.toLocaleString("en-US")} tokens`
      : dollars(b.limitMicroUsd!);
  return `The ${b.period === "day" ? "daily" : "monthly"} budget of ${limit} for ${b.projectId ? "this project" : "the organization"} is spent. Work goes on ${b.period === "day" ? "at 00:00 UTC" : "on the first of the month (UTC)"}, or when an administrator raises it.`;
}

/** Why nobody can say what this agent's work costs, or null. */
export function priceProblem({ agent: p, connection }: Chosen): string | null {
  if (!connection || pastGateway(connection.provider))
    return `${p.name} uses its coding tool's own sign-in, so its cost is unknown.`;
  if (p.model !== null && !priceOf(connection, p.model))
    return `The price of ${p.model} is unknown. Set it on ${connection.name}.`;
  const { fastMode, serviceTier = "default" } = p.options;
  return fastMode === true || serviceTier !== "default"
    ? `${p.name} asks for a faster tier, whose price is unknown. Turn it off.`
    : null;
}
const costLimited = (what: string) => `A cost budget applies here. ${what}`;

const resetsAt = (period: Budget["period"]) => {
  const now = new Date();
  const [year, month, date] = [now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()];
  return new Date(
    period === "day" ? Date.UTC(year, month, date + 1) : Date.UTC(year, month + 1, 1),
  ).toISOString();
};

/** One snapshot for all agents and projects on the page. */
export async function budgetCheck(tx: Executor, organizationId: string, projects: string[]) {
  const all = await spending(
    tx,
    and(
      eq(budget.organizationId, organizationId),
      or(isNull(budget.projectId), inArray(budget.projectId, projects)),
    ),
  );
  return (projectId: string | null, chosen: Chosen): { text: string; until?: string } | null => {
    const scoped = all.filter((s) => !s.budget.projectId || s.budget.projectId === projectId);
    if (scoped.some((s) => s.budget.limitMicroUsd !== null)) {
      const unknown = priceProblem(chosen);
      if (unknown) return { text: costLimited(unknown) };
    }
    const spent = scoped
      .filter((s) => reached(s))
      .toSorted((a, b) => resetsAt(b.budget.period).localeCompare(resetsAt(a.budget.period)))[0];
    return spent ? { text: spentText(spent), until: resetsAt(spent.budget.period) } : null;
  };
}

export const HOLD_SECONDS = 120;
/** The most a call can use, or `microUsd: null` with the reason when its cost cannot be known. */
export type Estimate = { tokens: number; microUsd: number } | { tokens: number; unknown: string };
export type Reservation = { refused: string; until?: Date } | { wait: true } | { held: boolean };

/**
 * Asks every budget that applies whether one more call may begin, and holds the most it can use.
 *
 * A call begins only while what is spent and what calls in flight may still spend are below the limit.
 * So a budget is passed by at most the last call, however many arrive together. Near the limit calls
 * take turns: `wait` means there is room left, but calls in flight may use it.
 */
export async function reserve(
  hub: Pick<Hub, "db">,
  call: {
    id: string;
    organizationId: string;
    projectId: string;
    estimate?: typeof modelCall.$inferSelect.estimate;
  },
  most: Estimate,
): Promise<Reservation> {
  const scope = appliesTo(call.organizationId, call.projectId);
  return hub.db.transaction(async (tx) => {
    // The lock comes first and alone: a statement that waited for it would still see what was before.
    const locked = await tx
      .select({ id: budget.id })
      .from(budget)
      .where(scope)
      .orderBy(budget.id)
      .for("update");
    const all = locked.length ? await spending(tx, scope) : [];
    const spent = all.find((s) => reached(s));
    if (spent) return { refused: spentText(spent), until: new Date(resetsAt(spent.budget.period)) };
    if ("unknown" in most && all.some((s) => s.budget.limitMicroUsd !== null))
      return { refused: costLimited(most.unknown) };
    if (all.some((s) => reached(s, true))) return { wait: true };
    await tx.insert(modelCall).values({
      ...call,
      tokens: most.tokens,
      microUsd: "unknown" in most ? 0 : most.microUsd,
      expiresAt: sql`now() + ${sql.raw(`interval '${HOLD_SECONDS} seconds'`)}`,
    });
    return { held: true };
  });
}
/** Keeps what calls in flight hold. */
export async function renewHolds(hub: Pick<Hub, "db">, ids: string[]): Promise<void> {
  if (ids.length)
    await hub.db
      .update(modelCall)
      .set({ expiresAt: sql`now() + ${sql.raw(`interval '${HOLD_SECONDS} seconds'`)}` })
      .where(inArray(modelCall.id, ids));
}

/** The gateway vanished without a final meter reading. Record the request once, even without a budget. */
export async function recoverCalls(hub: Pick<Hub, "db">) {
  await hub.db.transaction(async (tx) => {
    const expired = await tx
      .delete(modelCall)
      .where(sql`${modelCall.expiresAt}<now()`)
      .returning();
    for (const { id, organizationId, projectId, estimate, microUsd, createdAt } of expired) {
      if (!estimate) continue;
      const spent = { ...estimate, cachedInputTokens: 0, outputTokens: 0 };
      const [added] = await tx
        .insert(usageRecord)
        .values({
          id,
          organizationId,
          projectId,
          ...spent,
          source: "gateway",
          estimated: true,
          at: createdAt,
          unpricedMicroUsd: estimate.costMicroUsd === null ? microUsd : 0,
        })
        .onConflictDoNothing()
        .returning({ id: usageRecord.id });
      if (added) await addUsage(tx, { organizationId, projectId, jobId: estimate.jobId }, spent);
    }
  });
}
export const releaseHold = (tx: Executor, id: string) =>
  tx.delete(modelCall).where(eq(modelCall.id, id));

// ---------------------------------------------------------- configuration

/** Budgets, prices and agents must fit each other, so one organization changes them one at a time. */
export const lockModelSettings = (w: Write) =>
  w.tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`models:${w.organizationId}`}))`);

const inUse = async (tx: Executor, organizationId: string): Promise<Chosen[]> =>
  tx
    .select({ agent, connection: modelConnection })
    .from(agent)
    .leftJoin(modelConnection, eq(modelConnection.id, agent.connectionId))
    .where(and(eq(agent.organizationId, organizationId), isNull(agent.archivedAt)))
    .orderBy(asc(agent.name));
const isShared = (c: Chosen) => c.connection?.credentialKind !== "person";

/** Refuses a change that would leave a shared agent without a price under the organization's cost budget. */
export async function requirePrices(w: Write): Promise<void> {
  const [limited] = await w.tx
    .select({ id: budget.id })
    .from(budget)
    .where(
      and(
        eq(budget.organizationId, w.organizationId),
        isNull(budget.projectId),
        sql`${budget.limitMicroUsd} is not null`,
      ),
    )
    .limit(1);
  if (limited) refuseUnpriced((await inUse(w.tx, w.organizationId)).filter(isShared));
}
function refuseUnpriced(agents: Chosen[]): void {
  const problem = agents.map(priceProblem).find((p) => p !== null);
  if (problem)
    throw new ShiftError(
      "invalid",
      `A cost budget needs the price of every model it covers. ${problem} Or limit tokens instead.`,
    );
}

async function checkBudget(
  w: Write,
  principal: Principal,
  input: z.output<typeof budgetInput>,
): Promise<void> {
  if (input.limitMicroUsd === null && input.limitTokens === null)
    throw new ShiftError("invalid", "Set a cost limit, a token limit or both.");
  const target = input.projectId
    ? await requireProject(w.tx, principal, input.projectId, "readProject")
    : null;
  if (input.limitMicroUsd === null) return;
  const agents = (await inUse(w.tx, w.organizationId)).filter(isShared);
  refuseUnpriced(
    target
      ? agents.filter((c) =>
          [target.defaultAgentId, target.policy.reviewAgentId].includes(c.agent.id),
        )
      : agents,
  );
}

function manageBudgets<T>(
  hub: Hub,
  principal: Principal,
  run: (w: Write, now: Principal) => Promise<T>,
): Promise<T> {
  return write(hub, principal.organizationId, async (w) => {
    const now = await refresh(w.tx, principal);
    requireCan(now, "manageBudgets");
    await lockModelSettings(w);
    const result = await run(w, now);
    // Work a spent budget held back can start as soon as the limit moves.
    await w.notify("work", "budget");
    await w.notify("settings", "budgets");
    return result;
  });
}
/** A budget has no name of its own. The log says whose it is. */
async function named(w: Write, id: string, projectId: string | null) {
  const [found] = projectId
    ? await w.tx
        .select({ name: project.name })
        .from(project)
        .where(own(project, w.organizationId, projectId))
    : [];
  return { kind: "budget", id, name: found?.name ?? "the organization" };
}

export function createBudget(
  hub: Hub,
  principal: Principal,
  raw: z.input<typeof budgetInput>,
): Promise<string> {
  const input = budgetInput.parse(raw);
  return manageBudgets(hub, principal, async (w, now) => {
    await checkBudget(w, now, input);
    const id = newId("bud");
    await w.tx.insert(budget).values({ id, organizationId: w.organizationId, ...input });
    await w.audit(actor(now), "budget.create", await named(w, id, input.projectId), input);
    return id;
  });
}
const lockBudget = async (w: Write, id: string): Promise<Budget> => {
  const [row] = await w.tx
    .select()
    .from(budget)
    .where(and(eq(budget.id, id), eq(budget.organizationId, w.organizationId)))
    .for("update");
  if (!row) throw notFound("budget");
  return row;
};
const limits = ({ projectId, period, limitMicroUsd, limitTokens }: Budget) => ({
  projectId,
  period,
  limitMicroUsd,
  limitTokens,
});
export function updateBudget(
  hub: Hub,
  principal: Principal,
  id: string,
  raw: z.input<typeof budgetInput>,
): Promise<void> {
  const input = budgetInput.parse(raw);
  return manageBudgets(hub, principal, async (w, now) => {
    const row = await lockBudget(w, id);
    await checkBudget(w, now, input);
    await w.tx.update(budget).set(input).where(eq(budget.id, id));
    await w.audit(actor(now), "budget.update", await named(w, id, input.projectId), {
      from: limits(row),
      to: input,
    });
  });
}
export const removeBudget = (hub: Hub, principal: Principal, id: string): Promise<void> =>
  manageBudgets(hub, principal, async (w, now) => {
    const row = await lockBudget(w, id);
    await w.tx.delete(budget).where(eq(budget.id, id));
    await w.audit(actor(now), "budget.remove", await named(w, id, row.projectId), limits(row));
  });

export async function listBudgets(hub: Hub, principal: Principal): Promise<BudgetView[]> {
  if (!can(principal, "manageBudgets")) requireCan(principal, "readUsage");
  const [all, agents, readable] = await Promise.all([
    spending(hub.db, eq(budget.organizationId, principal.organizationId)),
    inUse(hub.db, principal.organizationId),
    hub.db
      .select({ id: project.id, name: project.name })
      .from(project)
      .where(readableProjects(principal)),
  ]);
  const unpriced = agents.filter((c) => priceProblem(c) !== null).map((c) => c.agent.name);
  return all.map((s) => ({
    id: s.budget.id,
    ...limits(s.budget),
    project: s.budget.projectId
      ? {
          id: s.budget.projectId,
          name: readable.find((p) => p.id === s.budget.projectId)?.name ?? null,
        }
      : null,
    spentMicroUsd: s.microUsd,
    spentTokens: s.tokens,
    spent: reached(s),
    resetsAt: resetsAt(s.budget.period),
    unpricedAgents: s.budget.limitMicroUsd === null ? [] : unpriced,
  }));
}
