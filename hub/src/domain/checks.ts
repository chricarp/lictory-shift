import {
  codingTools,
  pastGateway,
  type CodingTool,
  type ModelEntry,
  type ModelWire,
} from "@lictory/shift-contracts";
import { rank } from "@lictory/shift-contracts/prices";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { breaker, connection, modelConnection, agent, project } from "../db/schema.ts";
import {
  askOnce,
  checkOpenRouterKey,
  endpointOf,
  listModels,
  spokenWires,
} from "../gateway/providers.ts";
import { UpstreamError } from "../gateway/upstream.ts";
import { hostWhere, repositories } from "../hosts/credentials.ts";
import type { Principal } from "./access.ts";
import { closeBreaker } from "./breaker.ts";
import { lockModelSettings } from "./budgets.ts";
import { logError, ShiftError, write, type Hub } from "./core.ts";
import {
  changed,
  createConnection,
  createAgent,
  readConnection,
  removeConnection,
} from "./models.ts";

// A connection works when the other side said so. Whatever it said last is kept on the row, for the
// first steps, for settings, and for whoever wonders why nothing starts.

type Models = typeof modelConnection.$inferSelect;
type Host = typeof connection.$inferSelect;
const ASK_MS = 45_000;

/** What a refusal says, or the error itself when it is ours. */
function said(error: unknown): string {
  if (error instanceof UpstreamError || error instanceof ShiftError) return error.message;
  if ((error as Error).name === "TimeoutError")
    return `It did not answer within ${ASK_MS / 1000} seconds. A server that still loads its model needs longer.`;
  throw error;
}

/** What to offer of a long list: the vendors' models we know, best first, or else all of a server's own. */
function choose(offered: ModelEntry[], own: boolean): ModelEntry[] {
  const known = offered
    .flatMap((entry) => {
      const at = rank(entry.id);
      return at === null ? [] : [{ entry, at }];
    })
    .toSorted((a, b) => a.at - b.at)
    .map((m) => m.entry);
  return own || !known.length ? offered.slice(0, 50) : known.slice(0, 20);
}

async function ask(
  hub: Hub,
  row: Models,
  thorough: boolean,
): Promise<Pick<Models, "models" | "wires" | "problem">> {
  const found = { models: row.models, wires: row.wires };
  try {
    const signal = () => AbortSignal.timeout(ASK_MS);
    const endpoint = await endpointOf(hub, row);
    if (row.provider === "openrouter") await checkOpenRouterKey(endpoint, signal());
    const offered = await listModels(endpoint, signal());
    if (!found.wires.length) found.wires = await spokenWires(endpoint, signal());
    if (!found.wires.length)
      return { ...found, problem: "No model server answers there. Check the address." };
    if (!found.models.length) found.models = choose(offered ?? [], row.provider === "self-hosted");
    const [first] = found.models;
    if (!first) return { ...found, problem: "It lists no models. Add the ones to use." };
    // A list can be free to read for a key whose credit is spent.
    if (thorough) await askOnce(endpoint, found.wires[0]!, first.id, signal());
    return { ...found, problem: null };
  } catch (error) {
    const outside = hub.config.SHIFT_LOCALHOST;
    const own = outside && row.baseUrl && new URL(row.baseUrl).hostname === outside;
    return {
      ...found,
      problem: own
        ? `${said(error)} A server on the hub's own machine must listen on all its addresses, not only on localhost.`
        : said(error),
    };
  }
}

/** Asks the provider now. `thorough` also has a model answer one word, which it may bill. */
async function checkModels(hub: Hub, row: Models, thorough: boolean): Promise<void> {
  if (pastGateway(row.provider)) return;
  const next = await ask(hub, row, thorough);
  await write(hub, row.organizationId, async (w) => {
    await lockModelSettings(w);
    const [before] = await w.tx
      .select()
      .from(modelConnection)
      .where(
        and(
          eq(modelConnection.id, row.id),
          eq(modelConnection.organizationId, w.organizationId),
          isNull(modelConnection.removedAt),
        ),
      )
      .for("update");
    // The answer is about what was asked. Whoever changed that meanwhile asks again.
    if (!before || before.secretId !== row.secretId || before.baseUrl !== row.baseUrl) return;
    await w.tx
      .update(modelConnection)
      .set({
        problem: next.problem,
        checkedAt: new Date(),
        wires: before.wires.length ? before.wires : next.wires,
        models: before.models.length ? before.models : next.models,
      })
      .where(eq(modelConnection.id, row.id));
    // Only an answer shows that it answers again. Then nobody waits out the pause any longer.
    if (thorough && !next.problem) await closeBreaker(w, "model", row.id);
    if (before.problem !== next.problem || !before.checkedAt || !before.models.length)
      await changed(w, row.id);
  });
}
const modelRow = async (hub: Hub, organizationId: string, id: string) => {
  const [row] = await hub.db
    .select()
    .from(modelConnection)
    .where(and(eq(modelConnection.id, id), eq(modelConnection.organizationId, organizationId)));
  return row;
};

/** The agent that suits a model best among those that speak a protocol of its connection. */
function codingToolFor({ provider, wires }: Models, model: string): CodingTool {
  const speaks = (wire: ModelWire) => wires.includes(wire);
  if (speaks("anthropic-messages") && (provider === "anthropic" || /claude/i.test(model)))
    return "claude";
  if (speaks("openai-responses") && (provider === "openai" || /gpt/i.test(model))) return "codex";
  return "opencode";
}
/** Whoever connects models wants an agent that uses them: makes one, unless there already is one like it. */
async function ensureAgent(hub: Hub, principal: Principal, row: Models): Promise<void> {
  const [model] = row.models;
  const own = row.credentialKind === "person";
  const codingTool = row.codingTool ?? (model && codingToolFor(row, model.id));
  if (!codingTool) return;
  const others = await hub.db
    .select({ agent, kind: modelConnection.credentialKind, owner: modelConnection.ownerUserId })
    .from(agent)
    .leftJoin(modelConnection, eq(modelConnection.id, agent.connectionId))
    .where(eq(agent.organizationId, row.organizationId));
  // Agents from before there was a connection work with this one.
  const without = others.filter(
    ({ agent: p }) => !own && !p.connectionId && !p.archivedAt && p.codingTool === codingTool,
  );
  if (without.length)
    await hub.db
      .update(agent)
      .set({ connectionId: row.id, model: row.codingTool ? null : model!.id })
      .where(
        and(
          eq(agent.organizationId, row.organizationId),
          inArray(
            agent.id,
            without.map((o) => o.agent.id),
          ),
        ),
      );
  const alike = others.some(
    (o) =>
      o.agent.connectionId === row.id ||
      (o.agent.codingTool === codingTool &&
        !o.agent.archivedAt &&
        (own ? o.owner === row.ownerUserId : o.kind !== "person")),
  );
  if (alike) return;
  const { label } = codingTools[codingTool];
  const by = principal.kind === "person" ? principal.name.split(" ")[0] : "";
  const names = [own ? `${label} (${by})` : label, `${label} (${row.name})`];
  const name = names.find((n) => !others.some((o) => o.agent.name === n && !o.agent.archivedAt));
  if (!name) return;
  const made = await createAgent(hub, principal, {
    name: name.slice(0, 80),
    codingTool,
    connectionId: row.id,
    model: row.codingTool ? null : model!.id,
    // The container is the limit.
    runtimeMode: "full-access",
  }).catch((error: unknown) => {
    // Someone else made it just now, or may not make one, or a budget needs a price first.
    if (!(error instanceof ShiftError)) throw error;
    return null;
  });
  // Projects made before there was an agent wait for one.
  if (made && !own)
    await write(hub, row.organizationId, async (w) => {
      const waiting = await w.tx
        .update(project)
        .set({ defaultAgentId: made })
        .where(and(eq(project.organizationId, w.organizationId), isNull(project.defaultAgentId)))
        .returning({ id: project.id });
      for (const { id } of waiting) await w.notify("project", id, id);
    });
}

/** Connects models for a person: what the provider refuses leaves nothing behind but its reason. */
export async function connectModels(
  hub: Hub,
  principal: Principal,
  input: Parameters<typeof createConnection>[2],
) {
  const id = await createConnection(hub, principal, input);
  await checkConnection(hub, principal, id);
  const made = await readConnection(hub, principal, id);
  if (!made.problem) return made;
  await removeConnection(hub, principal, id);
  throw new ShiftError("invalid", made.problem);
}
/** What follows when a person saves a connection or asks about it. */
export async function checkConnection(hub: Hub, principal: Principal, id: string): Promise<void> {
  const row = await modelRow(hub, principal.organizationId, id);
  if (!row) return;
  await checkModels(hub, row, true);
  const now = await modelRow(hub, principal.organizationId, id);
  if (now && !now.problem) await ensureAgent(hub, principal, now);
}

/** Work was refused for its credential: everyone sees it now, and Shift asks until it works again. */
export async function credentialRefused(hub: Hub, row: Models): Promise<void> {
  if (row.problem) return;
  await write(hub, row.organizationId, async (w) => {
    const done = await w.tx
      .update(modelConnection)
      .set({ problem: "The key was refused. Enter another one.", checkedAt: new Date() })
      .where(
        and(
          eq(modelConnection.id, row.id),
          eq(modelConnection.organizationId, w.organizationId),
          eq(modelConnection.secretId, row.secretId ?? ""),
          isNull(modelConnection.problem),
        ),
      )
      .returning({ id: modelConnection.id });
    if (done.length) await changed(w, row.id);
  });
}

// -------------------------------------------------------------- code hosts

/** Keeps what the host said, if it was still asked with the same credential. */
export const hostAnswered = (hub: Hub, row: Host, problem: string | null): Promise<void> =>
  write(hub, row.organizationId, async (w) => {
    const [before] = await w.tx
      .select()
      .from(connection)
      .where(hostWhere(w.organizationId, row.id))
      .for("update");
    if (!before || before.secretId !== row.secretId) return;
    await w.tx
      .update(connection)
      .set({ problem, checkedAt: new Date() })
      .where(hostWhere(w.organizationId, row.id));
    if (!problem) await closeBreaker(w, "host", row.id);
    if (before.problem !== problem || !before.checkedAt) await w.notify("settings", row.id);
  });
/** Asks the code host for the repositories this connection sees. */
export async function askHost(hub: Hub, row: Host) {
  try {
    const seen = await repositories(hub, row);
    await hostAnswered(
      hub,
      row,
      seen.length ? null : "It sees no repository. Give it access to one on the host.",
    );
    return seen;
  } catch (error) {
    if (error instanceof ShiftError) await hostAnswered(hub, row, error.message);
    throw error;
  }
}

// --------------------------------------------------------------- the clock

/** Jobs failed on it, its pause is over, and no job is trying it. There may be none left that needs it. */
const untried = (id: unknown) => sql`exists (select 1 from ${breaker}
  where ${breaker.key} = ${id} and ${breaker.until} < now() and coalesce(${breaker.probeUntil} < now(), true))`;
/** Every six hours, and soon again while something is wrong. Only what somebody has checked before. */
const due = (table: typeof modelConnection | typeof connection) => sql`
  ${table.checkedAt} < now() - case when ${table.problem} is null and not ${untried(table.id)}
    then interval '6 hours' else interval '5 minutes' end`;

/** Asks a few connections whose answer has grown old. Taking a row moves its time, so workers never share one. */
export async function checkConnections(hub: Hub): Promise<void> {
  const models = await hub.db
    .update(modelConnection)
    .set({ checkedAt: sql`now()` })
    .where(
      sql`${modelConnection.id} in (select id from ${modelConnection} where ${and(
        eq(modelConnection.enabled, true),
        isNull(modelConnection.removedAt),
        due(modelConnection),
      )} order by checked_at limit 10 for update skip locked)`,
    )
    .returning({ row: modelConnection, untried: untried(modelConnection.id).mapWith(Boolean) });
  const hosts = await hub.db
    .update(connection)
    .set({ checkedAt: sql`now()` })
    .where(
      sql`${connection.id} in (select id from ${connection} where ${connection.secretId} is not null and ${connection.kind} <> 'lictory' and ${due(connection)} order by checked_at limit 10 for update skip locked)`,
    )
    .returning();
  await Promise.all([
    // A list may be free where answers are not, so what once failed has to answer again.
    ...models.map(({ row, untried }) =>
      checkModels(hub, row, untried || row.problem !== null).catch((error: unknown) =>
        logError(error, { task: "connections", connection: row.id }),
      ),
    ),
    ...hosts.map((row) =>
      askHost(hub, row).catch((error: unknown) => {
        if (!(error instanceof ShiftError))
          logError(error, { task: "connections", connection: row.id });
      }),
    ),
  ]);
}
