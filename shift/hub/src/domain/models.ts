import {
  codingTools,
  codingToolOptions,
  agentInput,
  pastGateway,
  providerFacts,
  modelConnectionInput,
  type ModelConnectionView,
  type ModelEntry,
  type AgentView,
} from "@lictory/shift-contracts";
import { and, asc, eq, isNull, isNotNull, ne, or, sql } from "drizzle-orm";
import type { z } from "zod";
import type { Executor } from "../db/client.ts";
import { user } from "../db/auth-schema.ts";
import { modelConnection, agent, project, projectMember, schedule } from "../db/schema.ts";
import {
  endpointOf,
  hostProblem,
  invalid,
  listModels,
  secretProblem,
} from "../gateway/providers.ts";
import { urlProblem, UpstreamError } from "../gateway/upstream.ts";
import {
  actor,
  can,
  projectCapabilitiesOf,
  readableProjects,
  refresh,
  requireCan,
  requireProject,
  type Principal,
} from "./access.ts";
import { availability } from "./eligibility.ts";
import { closeBreaker, openBreakers } from "./breaker.ts";
import { lockModelSettings, requirePrices } from "./budgets.ts";
import { newId, notFound, ShiftError, write, type Actor, type Hub, type Write } from "./core.ts";
import { checkHelpers } from "./helpers.ts";
import { signOutEverywhere } from "./machine-sign-ins.ts";
import { MODEL_SECRET, agentProblem } from "./model-access.ts";
import { deleteSecret, storeSecret } from "./secrets.ts";
import { organizationRules } from "./settings.ts";

type Connection = typeof modelConnection.$inferSelect;
type Agent = typeof agent.$inferSelect;
type ConnectionInput = z.output<typeof modelConnectionInput>;

const unique = (what: string) => (error: unknown) => {
  if ((error as { cause?: { code?: string } }).cause?.code === "23505")
    throw new ShiftError("conflict", `Another ${what} uses this name. Choose another.`);
  throw error;
};

// ------------------------------------------------------------ connections

const isOwn = (p: Principal, row: Pick<Connection, "ownerUserId">) =>
  p.kind === "person" && !p.token && row.ownerUserId === p.userId;

type ConnectionStep = ModelConnectionView["steps"][number];
function connectionSteps(p: Principal, row: Connection): ConnectionStep[] {
  const manages = can(p, "manageConnections");
  if (row.credentialKind === "person" && !isOwn(p, row)) return manages ? ["remove"] : [];
  if (row.credentialKind !== "person" && !manages) return [];
  return [
    "update",
    // Only the coding tool itself can say whether its own sign-in works.
    ...(pastGateway(row.provider) ? [] : (["test"] as const)),
    row.enabled ? "disable" : "enable",
    "remove",
  ];
}
/** A connection the principal may take this step on. A colleague's own one does not exist for others. */
export async function requireConnection(
  tx: Executor,
  p: Principal,
  id: string,
  step: ConnectionStep,
): Promise<Connection> {
  const [row] = await tx
    .select()
    .from(modelConnection)
    .where(
      and(
        eq(modelConnection.id, id),
        eq(modelConnection.organizationId, p.organizationId),
        isNull(modelConnection.removedAt),
      ),
    );
  const steps = row ? connectionSteps(p, row) : [];
  if (!row || !steps.length) throw notFound("model connection");
  if (steps.includes(step)) return row;
  if ((step === "enable" || step === "disable") && steps.includes("update")) return row;
  throw step === "test" && pastGateway(row.provider)
    ? new ShiftError("invalid", "Only the agent itself can check this. Start a job with it.")
    : new ShiftError("forbidden", "Only its owner can do this. You can remove it.");
}
function requireKind(p: Principal, kind: Connection["credentialKind"]): void {
  if (kind !== "person") return requireCan(p, "manageConnections");
  if (p.kind !== "person" || p.token)
    throw new ShiftError("forbidden", "Only a person can add their own connection, signed in.");
}

/** Checks everything about a connection that does not need the provider. Returns it as stored. */
function checkConnection(hub: Hub, input: ConnectionInput): ConnectionInput {
  const { provider, credentialKind: kind } = input;
  const facts = providerFacts[provider];
  if (input.secret !== undefined) invalid(secretProblem(provider, input.secret));
  if (new Set(input.models.map((m) => m.id)).size < input.models.length)
    invalid("A model is listed twice. Remove one of them.");
  if (provider === "plan" || provider === "tool-token") {
    if (!input.codingTool) throw new ShiftError("invalid", "Choose the agent this belongs to.");
    const { label, plan, token } = codingTools[input.codingTool];
    const way = provider === "plan" ? plan : token;
    if (!way)
      throw new ShiftError(
        "invalid",
        provider === "tool-token" && plan
          ? `${label} takes no token. Connect a ${plan.label} and sign in on a machine, or use an API key.`
          : `${label} has no such sign-in. Use an API key.`,
      );
    if (provider === "plan" && input.secret !== undefined)
      invalid(`A ${way.label} has no credential to enter. Sign in on a machine.`);
    if (!way.shared && kind !== "person")
      invalid(
        `A ${way.label} belongs to one person. Add it as your own, or use an API key for shared work.`,
      );
    return { ...input, wires: [], baseUrl: null };
  }
  const baseUrl = fromContainer(hub, provider, input.baseUrl);
  if (input.codingTool) invalid("Only a plan or a tool's own token belongs to one agent.");
  if (baseUrl) invalid(urlProblem(baseUrl, kind === "person"));
  invalid(hostProblem(provider, baseUrl));
  const other = input.wires.find((w) => !facts.wires.includes(w));
  if (other) invalid(`${facts.label} does not speak ${other}.`);
  const known = provider === "self-hosted" ? [] : [...facts.wires];
  return { ...input, baseUrl, wires: input.wires.length ? input.wires : known };
}
/** In a container, localhost is the container. Whoever types it means the machine around it. */
function fromContainer(hub: Hub, provider: Connection["provider"], baseUrl: string | null) {
  const { SHIFT_LOCALHOST: outside } = hub.config;
  if (!outside || !baseUrl || provider !== "self-hosted") return baseUrl;
  const url = URL.parse(baseUrl);
  if (!url || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return baseUrl;
  url.hostname = outside;
  return url.href.replace(/\/$/, "");
}
const audited = ({
  name,
  provider,
  credentialKind,
  codingTool,
  wires,
  baseUrl,
  models,
}: ConnectionInput) => ({
  name,
  provider,
  credentialKind,
  codingTool,
  wires,
  baseUrl,
  models: models.map((m) => m.id),
});
const target = (row: Pick<Connection, "id" | "name">) => ({
  kind: "model_connection",
  id: row.id,
  name: row.name,
});
/** Clients read settings again, held-back work is looked at again, and the gateway checks its calls. */
export async function changed(w: Write, id: string): Promise<void> {
  await w.notify("settings", id);
  await w.notify("work", id);
}
const settings = <T>(
  hub: Hub,
  principal: Principal,
  run: (w: Write, now: Principal) => Promise<T>,
): Promise<T> =>
  write(hub, principal.organizationId, async (w) => {
    const now = await refresh(w.tx, principal);
    await lockModelSettings(w);
    return run(w, now);
  });

export function createConnection(
  hub: Hub,
  principal: Principal,
  raw: z.input<typeof modelConnectionInput>,
): Promise<string> {
  const input = checkConnection(hub, modelConnectionInput.parse(raw));
  const { secret, ...columns } = input;
  return settings(hub, principal, async (w, now) => {
    requireKind(now, input.credentialKind);
    if (
      input.credentialKind === "person" &&
      !(await organizationRules(w.tx, w.organizationId)).floor.personalConnections
    )
      throw new ShiftError(
        "forbidden",
        "Your organization does not allow personal connections. Ask an administrator for a shared one.",
      );
    if (!secret && providerFacts[input.provider].secret === "required")
      throw new ShiftError("invalid", `Enter the ${providerFacts[input.provider].secretHint}.`);
    const by = actor(now);
    const id = newId("mc");
    await w.tx.insert(modelConnection).values({
      id,
      organizationId: w.organizationId,
      ...columns,
      ownerUserId: input.credentialKind === "person" ? by.id : null,
      secretId: secret
        ? await storeSecret(w.tx, hub.config, w.organizationId, MODEL_SECRET, secret)
        : null,
    });
    await w.audit(by, "model_connection.create", target({ id, name: input.name }), audited(input));
    await changed(w, id);
    return id;
  }).catch(unique("model connection"));
}

/** Where the credential goes. Behind one name two paths can be two servers. */
const effective = ({ provider, baseUrl }: Pick<Connection, "provider" | "baseUrl">) => {
  const url = baseUrl ?? providerFacts[provider].baseUrl;
  return url && new URL(url).href.replace(/\/+$/, "");
};
export function updateConnection(
  hub: Hub,
  principal: Principal,
  id: string,
  raw: z.input<typeof modelConnectionInput>,
): Promise<void> {
  const input = checkConnection(hub, modelConnectionInput.parse(raw));
  const { secret, ...columns } = input;
  return settings(hub, principal, async (w, now) => {
    const row = await requireConnection(w.tx, now, id, "update");
    if (
      row.provider !== input.provider ||
      row.credentialKind !== input.credentialKind ||
      row.codingTool !== input.codingTool
    )
      throw new ShiftError(
        "invalid",
        "A connection keeps its provider and its owner. Add another connection instead.",
      );
    // Otherwise whoever may edit the address could have the stored key sent to their own server.
    if (row.secretId && !secret && effective(row) !== effective(input))
      throw new ShiftError("invalid", "The address changed. Enter the credential again.");
    const next = {
      ...row,
      ...columns,
      wires: input.wires.length ? input.wires : row.wires,
      secretId: secret
        ? await storeSecret(w.tx, hub.config, w.organizationId, MODEL_SECRET, secret)
        : row.secretId,
    };
    for (const p of await agentsOf(w.tx, row)) {
      const broken = agentProblem(p, { ...next, enabled: true });
      if (broken && !agentProblem(p, { ...row, enabled: true }))
        throw new ShiftError("conflict", `The agent ${p.name} would stop working. ${broken}`);
    }
    await w.tx.update(modelConnection).set(next).where(eq(modelConnection.id, id));
    if (secret && row.secretId) await deleteSecret(w.tx, w.organizationId, row.secretId);
    await requirePrices(w);
    await w.audit(actor(now), "model_connection.update", target(next), {
      ...audited(input),
      credentialChanged: secret !== undefined,
    });
    // Whatever failed before was said about the old settings.
    await closeBreaker(w, "model", id);
    await changed(w, id);
  }).catch(unique("model connection"));
}
/** Agents in use that name this connection. */
const agentsOf = (tx: Executor, row: Pick<Connection, "id" | "organizationId">) =>
  tx
    .select()
    .from(agent)
    .where(
      and(
        eq(agent.connectionId, row.id),
        eq(agent.organizationId, row.organizationId),
        isNull(agent.archivedAt),
      ),
    )
    .orderBy(asc(agent.name));

export const setConnectionEnabled = (
  hub: Hub,
  principal: Principal,
  id: string,
  enabled: boolean,
): Promise<void> =>
  settings(hub, principal, async (w, now) => {
    const row = await requireConnection(w.tx, now, id, enabled ? "enable" : "disable");
    if (row.enabled === enabled) return;
    await w.tx.update(modelConnection).set({ enabled }).where(eq(modelConnection.id, id));
    await w.audit(
      actor(now),
      enabled ? "model_connection.enable" : "model_connection.disable",
      target(row),
    );
    await changed(w, id);
  });

/** Forgets the credential for good. Whatever still runs on it loses its model at once. */
export const removeConnection = (hub: Hub, principal: Principal, id: string): Promise<void> =>
  settings(hub, principal, async (w, now) => {
    const row = await requireConnection(w.tx, now, id, "remove");
    const used = await agentsOf(w.tx, row);
    // An administrator cannot edit a person's own agents, so theirs go with the connection.
    const theirs = row.credentialKind === "person" && !isOwn(now, row);
    if (used.length && !theirs)
      throw new ShiftError(
        "conflict",
        `Used by ${used.map((p) => p.name).join(", ")}. Give those agents another connection or archive them first.`,
      );
    await drop(w, actor(now), row, used);
  });
async function drop(w: Write, by: Actor, row: Connection, used: { name: string }[]) {
  if (used.length)
    await w.tx
      .update(agent)
      .set({ archivedAt: new Date() })
      .where(
        and(
          eq(agent.connectionId, row.id),
          eq(agent.organizationId, w.organizationId),
          isNull(agent.archivedAt),
        ),
      );
  await w.tx
    .update(modelConnection)
    .set({ removedAt: new Date(), enabled: false, secretId: null })
    .where(eq(modelConnection.id, row.id));
  if (row.secretId) await deleteSecret(w.tx, w.organizationId, row.secretId);
  await signOutEverywhere(w, row.id);
  await w.audit(by, "model_connection.remove", target(row), {
    archivedAgents: used.map((p) => p.name),
  });
  await changed(w, row.id);
}
/** Forgets the model credentials somebody brought along, for when they leave. */
export async function dropOwnConnections(w: Write, by: Actor, userId: string): Promise<void> {
  const rows = await w.tx
    .select()
    .from(modelConnection)
    .where(
      and(
        eq(modelConnection.organizationId, w.organizationId),
        eq(modelConnection.ownerUserId, userId),
        isNull(modelConnection.removedAt),
      ),
    );
  for (const row of rows) await drop(w, by, row, await agentsOf(w.tx, row));
}

export async function listConnections(
  hub: Hub,
  principal: Principal,
): Promise<ModelConnectionView[]> {
  const own = principal.kind === "person" && !principal.token ? principal.userId : "";
  const rows = await hub.db
    .select({
      row: modelConnection,
      owner: user.name,
      agents: sql<number>`(select count(*)::int from ${agent} p where p.connection_id = ${modelConnection.id} and p.archived_at is null)`,
    })
    .from(modelConnection)
    .leftJoin(user, eq(user.id, modelConnection.ownerUserId))
    .where(
      and(
        eq(modelConnection.organizationId, principal.organizationId),
        isNull(modelConnection.removedAt),
        can(principal, "manageConnections") ? undefined : eq(modelConnection.ownerUserId, own),
      ),
    )
    .orderBy(asc(sql`lower(${modelConnection.name})`));
  const down = await openBreakers(hub.db, principal.organizationId);
  return rows.map(({ row, owner, agents }) => {
    const steps = connectionSteps(principal, row);
    const { provider, codingTool, wires, baseUrl, models, secretId } = row;
    return {
      id: row.id,
      name: row.name,
      credentialKind: row.credentialKind,
      owner: row.ownerUserId ? { id: row.ownerUserId, name: owner ?? "Former member" } : null,
      enabled: row.enabled,
      agents,
      steps,
      problem: row.problem ?? down(row.id, null)?.text ?? null,
      checkedAt: row.checkedAt?.toISOString() ?? null,
      settings: steps.includes("update")
        ? { provider, codingTool, wires, baseUrl, hasSecret: secretId !== null, models }
        : null,
    };
  });
}
export async function readConnection(
  hub: Hub,
  principal: Principal,
  id: string,
): Promise<ModelConnectionView> {
  const found = (await listConnections(hub, principal)).find((c) => c.id === id);
  if (!found) throw notFound("model connection");
  return found;
}

// -------------------------------------------------------- asking providers

const ASK_MS = 45_000;
const unanswered = (error: unknown): never => {
  throw error instanceof UpstreamError
    ? new ShiftError("invalid", `The provider did not list its models. ${error.message}`)
    : error;
};

/** What the provider of a saved connection offers. */
export async function discoverModels(
  hub: Hub,
  principal: Principal,
  id: string,
): Promise<ModelEntry[]> {
  const row = await requireConnection(hub.db, principal, id, "test");
  return (
    (await listModels(await endpointOf(hub, row), AbortSignal.timeout(ASK_MS)).catch(unanswered)) ??
    []
  );
}

// --------------------------------------------------------------- agents

const isPersonal = (connection: Pick<Connection, "credentialKind"> | null) =>
  connection?.credentialKind === "person";
type Chosen = { agent: Agent; connection: Connection | null };

async function requireAgent(w: Write, p: Principal, id: string): Promise<Chosen> {
  const [found] = await w.tx
    .select({ agent, connection: modelConnection })
    .from(agent)
    .leftJoin(modelConnection, eq(modelConnection.id, agent.connectionId))
    .where(and(eq(agent.id, id), eq(agent.organizationId, w.organizationId)))
    .for("update", { of: agent });
  if (!found) throw notFound("agent");
  if (isPersonal(found.connection)) {
    if (!isOwn(p, found.connection!)) throw notFound("agent");
  } else requireCan(p, "manageAgents");
  return found;
}
/** Checks that coding tool, connection, models and options fit, and that the person may join them. */
async function checkAgent(
  w: Write,
  now: Principal,
  input: z.output<typeof agentInput>,
  id?: string,
): Promise<{ row: z.output<typeof agentInput>; connection: Connection | null }> {
  const { label } = codingTools[input.codingTool];
  const [connection] = input.connectionId
    ? await w.tx
        .select()
        .from(modelConnection)
        .where(
          and(
            eq(modelConnection.id, input.connectionId),
            eq(modelConnection.organizationId, w.organizationId),
            isNull(modelConnection.removedAt),
          ),
        )
    : [];
  const visible =
    connection && (isPersonal(connection) ? isOwn(now, connection) : can(now, "manageAgents"));
  if (input.connectionId && !visible) throw notFound("model connection");
  if (!isPersonal(connection ?? null)) requireCan(now, "manageAgents");

  const known = codingToolOptions[input.codingTool];
  for (const [id, value] of known ? Object.entries(input.options) : []) {
    const option = known!.find((o) => o.id === id);
    if (!option) invalid(`${label} has no option ${id}.`);
    if ((option!.values === null) !== (typeof value === "boolean"))
      invalid(
        `The option ${option!.label} takes ${option!.values ? "one of its values" : "on or off"}.`,
      );
  }
  const row = { ...input, helpers: [...new Set(input.helpers)].filter((h) => h !== id) };
  await checkHelpers(w, row.helpers, connection ?? null);
  invalid(
    agentProblem(
      { ...row, archivedAt: null },
      connection ? { ...connection, enabled: true } : null,
    ),
  );
  return { row, connection: connection ?? null };
}
/** An agent needs models from somewhere. Where only one place offers them, nobody has to choose it. */
async function connected(
  w: Write,
  now: Principal,
  input: z.output<typeof agentInput>,
): Promise<z.output<typeof agentInput>> {
  if (input.connectionId) return input;
  const rows = await w.tx
    .select()
    .from(modelConnection)
    .where(
      and(
        eq(modelConnection.organizationId, w.organizationId),
        eq(modelConnection.enabled, true),
        isNull(modelConnection.problem),
        isNull(modelConnection.removedAt),
        can(now, "manageAgents")
          ? ne(modelConnection.credentialKind, "person")
          : eq(modelConnection.ownerUserId, now.kind === "person" ? now.userId : ""),
      ),
    );
  const model = (row: Connection) => input.model ?? row.models[0]?.id ?? null;
  const fitting = rows.filter(
    (row) => !agentProblem({ ...input, model: model(row), archivedAt: null }, row),
  );
  const { label } = codingTools[input.codingTool];
  if (!fitting.length && !rows.length) requireCan(now, "manageAgents");
  if (!fitting.length)
    throw new ShiftError(
      "invalid",
      `Nothing connected has models for ${label}. Connect one first.`,
    );
  if (fitting.length > 1)
    throw new ShiftError(
      "invalid",
      `Choose where ${label} gets its models: ${fitting.map((c) => c.name).join(", ")}.`,
    );
  return { ...input, connectionId: fitting[0]!.id, model: model(fitting[0]!) };
}
const agentTarget = (id: string, name: string) => ({ kind: "agent", id, name });

export function createAgent(
  hub: Hub,
  principal: Principal,
  raw: z.input<typeof agentInput>,
): Promise<string> {
  const input = agentInput.parse(raw);
  return settings(hub, principal, async (w, now) => {
    const { row } = await checkAgent(w, now, await connected(w, now, input));
    const id = newId("prof");
    await w.tx.insert(agent).values({ id, organizationId: w.organizationId, ...row });
    await requirePrices(w);
    await w.audit(actor(now), "agent.create", agentTarget(id, row.name), row);
    await changed(w, id);
    return id;
  }).catch(unique("agent"));
}
export function updateAgent(
  hub: Hub,
  principal: Principal,
  id: string,
  raw: z.input<typeof agentInput>,
): Promise<void> {
  const input = agentInput.parse(raw);
  return settings(hub, principal, async (w, now) => {
    const before = await requireAgent(w, now, id);
    if (before.connection && !input.connectionId)
      throw new ShiftError("invalid", "Choose where this agent gets its models.");
    const { row, connection } = await checkAgent(w, now, input, id);
    if (isPersonal(before.connection) !== isPersonal(connection))
      throw new ShiftError(
        "invalid",
        "A shared agent and a personal one do not turn into each other. Create another agent.",
      );
    await w.tx.update(agent).set(row).where(eq(agent.id, id));
    await requirePrices(w);
    await w.audit(actor(now), "agent.update", agentTarget(id, row.name), row);
    await changed(w, id);
  }).catch(unique("agent"));
}
export const setAgentArchived = (
  hub: Hub,
  principal: Principal,
  id: string,
  archived: boolean,
): Promise<void> =>
  settings(hub, principal, async (w, now) => {
    const found = await requireAgent(w, now, id);
    if ((found.agent.archivedAt !== null) === archived) return;
    if (archived) {
      const [projects] = await w.tx
        .select({ n: sql<number>`count(*)::int` })
        .from(project)
        .where(
          and(
            eq(project.organizationId, w.organizationId),
            isNull(project.archivedAt),
            or(eq(project.defaultAgentId, id), sql`${project.policy}->>'reviewAgentId' = ${id}`),
          ),
        );
      const [schedules] = await w.tx
        .select({ n: sql<number>`count(*)::int` })
        .from(schedule)
        .where(
          and(
            eq(schedule.organizationId, w.organizationId),
            eq(schedule.agentId, id),
            eq(schedule.enabled, true),
          ),
        );
      const [leads] = await w.tx
        .select({ n: sql<number>`count(*)::int` })
        .from(agent)
        .where(
          and(
            eq(agent.organizationId, w.organizationId),
            isNull(agent.archivedAt),
            sql`${agent.helpers} ? ${id}`,
          ),
        );
      const users = [
        leads!.n && `${leads!.n} agent${leads!.n > 1 ? "s" : ""}`,
        projects!.n && `${projects!.n} project${projects!.n > 1 ? "s" : ""}`,
        schedules!.n && `${schedules!.n} schedule${schedules!.n > 1 ? "s" : ""}`,
      ].filter(Boolean);
      if (users.length)
        throw new ShiftError(
          "conflict",
          `${users.join(" and ")} still use ${found.agent.name}. Choose another agent there first.`,
        );
    } else
      invalid(
        agentProblem(
          { ...found.agent, archivedAt: null },
          found.connection && { ...found.connection, enabled: found.connection.removedAt === null },
        ),
      );
    await w.tx
      .update(agent)
      .set({ archivedAt: archived ? new Date() : null })
      .where(eq(agent.id, id));
    if (!archived) await requirePrices(w);
    await w.audit(
      actor(now),
      archived ? "agent.archive" : "agent.restore",
      agentTarget(id, found.agent.name),
    );
    await changed(w, id);
  }).catch(unique("agent"));

/** Whoever can start work somewhere, or set up the project it starts in, may see what to start it with. */
async function requireStarter(hub: Hub, p: Principal): Promise<void> {
  if (can(p, "manageAgents") || can(p, "createProject")) return;
  const rows = await hub.db
    .select({ id: project.id, visibility: project.visibility, memberRole: projectMember.role })
    .from(project)
    .leftJoin(
      projectMember,
      and(
        eq(projectMember.projectId, project.id),
        eq(projectMember.userId, p.kind === "person" ? p.userId : ""),
      ),
    )
    .where(readableProjects(p));
  if (!rows.some((r) => projectCapabilitiesOf(p, r.id, r).includes("startJob")))
    throw new ShiftError(
      "forbidden",
      "You cannot start work in any project. Ask a maintainer to add you to one.",
    );
}

export async function listAgents(
  hub: Hub,
  principal: Principal,
  archived = false,
  projectId?: string,
  scheduled = false,
): Promise<AgentView[]> {
  await requireStarter(hub, principal);
  const manages = can(principal, "manageAgents");
  const own = principal.kind === "person" ? principal.userId : "";
  const target = projectId ? await requireProject(hub.db, principal, projectId, "startJob") : null;
  const [rows, check] = await Promise.all([
    hub.db
      .select({ agent, connection: modelConnection, owner: user.name })
      .from(agent)
      .leftJoin(modelConnection, eq(modelConnection.id, agent.connectionId))
      .leftJoin(user, eq(user.id, modelConnection.ownerUserId))
      .where(
        and(
          eq(agent.organizationId, principal.organizationId),
          archived ? isNotNull(agent.archivedAt) : isNull(agent.archivedAt),
          manages
            ? undefined
            : or(
                isNull(agent.connectionId),
                ne(modelConnection.credentialKind, "person"),
                eq(modelConnection.ownerUserId, own),
              ),
        ),
      )
      .orderBy(asc(sql`lower(${agent.name})`)),
    availability(hub.db, principal.organizationId, target ? [target.id] : []),
  ]);
  return rows.map(({ agent: p, connection, owner }) => {
    const personal = isPersonal(connection);
    const mine = personal && isOwn(principal, connection!);
    const { organizationId: _, archivedAt, createdAt: __, ...fields } = p;
    return {
      ...fields,
      connection: connection && { id: connection.id, name: connection.name },
      owner: personal ? { id: connection!.ownerUserId!, name: owner ?? "Former member" } : null,
      archived: archivedAt !== null,
      ...check(
        target,
        { agent: p, connection },
        {
          sourceKind: scheduled ? "schedule" : principal.token ? "api" : "person",
          requestedBy: own,
          runBy: own,
          requestedByToken: principal.token?.id ?? null,
        },
      ),
      steps: (personal ? mine : manages)
        ? ["update", archivedAt ? ("restore" as const) : ("archive" as const)]
        : [],
    };
  });
}
export async function readAgent(hub: Hub, principal: Principal, id: string): Promise<AgentView> {
  const all = await listAgents(hub, principal);
  const found =
    all.find((p) => p.id === id) ??
    (await listAgents(hub, principal, true)).find((p) => p.id === id);
  if (!found) throw notFound("agent");
  return found;
}
