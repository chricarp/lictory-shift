import {
  harnesses,
  harnessOptions,
  profileInput,
  providerFacts,
  modelConnectionInput,
  type ModelConnectionView,
  type ModelEntry,
  type ProfileView,
} from "@lictory/shift-contracts";
import { and, asc, eq, isNull, isNotNull, ne, or, sql } from "drizzle-orm";
import type { z } from "zod";
import type { Executor } from "../db/client.ts";
import { user } from "../db/auth-schema.ts";
import { modelConnection, profile, project, projectMember, schedule } from "../db/schema.ts";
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
import { closeBreaker } from "./breaker.ts";
import { lockModelSettings, requirePrices } from "./budgets.ts";
import { newId, notFound, ShiftError, write, type Actor, type Hub, type Write } from "./core.ts";
import { checkHelpers } from "./helpers.ts";
import { MODEL_SECRET, profileProblem } from "./model-access.ts";
import { deleteSecret, storeSecret } from "./secrets.ts";
import { organizationRules } from "./settings.ts";

type Connection = typeof modelConnection.$inferSelect;
type Profile = typeof profile.$inferSelect;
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
    // Only the harness itself can say whether its own sign-in works.
    ...(row.provider === "harness-login" ? [] : (["test"] as const)),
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
  throw step === "test" && row.provider === "harness-login"
    ? new ShiftError(
        "invalid",
        "Only the agent itself can check this sign-in. Start a job with it.",
      )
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
  if (provider === "harness-login") {
    if (!input.harness)
      throw new ShiftError("invalid", "Choose the agent this sign-in belongs to.");
    const { label, signIn } = harnesses[input.harness];
    if (!signIn) throw new ShiftError("invalid", `${label} takes no sign-in from outside.`);
    if (!signIn.shared && kind !== "person")
      invalid(
        `A ${label} sign-in belongs to one person. Add it as your own, or use an API key for shared work.`,
      );
    return { ...input, wires: [], baseUrl: null };
  }
  const baseUrl = fromContainer(hub, provider, input.baseUrl);
  if (input.harness) invalid("Only an agent's own sign-in belongs to one agent.");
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
  harness,
  wires,
  baseUrl,
  models,
}: ConnectionInput) => ({
  name,
  provider,
  credentialKind,
  harness,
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

const effective = ({ provider, baseUrl }: Pick<Connection, "provider" | "baseUrl">) => {
  const url = baseUrl ?? providerFacts[provider].baseUrl;
  return url && new URL(url).origin;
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
      row.harness !== input.harness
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
    for (const p of await profilesOf(w.tx, row)) {
      const broken = profileProblem(p, { ...next, enabled: true });
      if (broken && !profileProblem(p, { ...row, enabled: true }))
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
/** Profiles in use that name this connection. */
const profilesOf = (tx: Executor, row: Pick<Connection, "id" | "organizationId">) =>
  tx
    .select()
    .from(profile)
    .where(
      and(
        eq(profile.connectionId, row.id),
        eq(profile.organizationId, row.organizationId),
        isNull(profile.archivedAt),
      ),
    )
    .orderBy(asc(profile.name));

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
    const used = await profilesOf(w.tx, row);
    // An administrator cannot edit a person's own profiles, so theirs go with the connection.
    const theirs = row.credentialKind === "person" && !isOwn(now, row);
    if (used.length && !theirs)
      throw new ShiftError(
        "conflict",
        `Used by ${used.map((p) => p.name).join(", ")}. Give those profiles another connection or archive them first.`,
      );
    await drop(w, actor(now), row, used);
  });
async function drop(w: Write, by: Actor, row: Connection, used: { name: string }[]) {
  if (used.length)
    await w.tx
      .update(profile)
      .set({ archivedAt: new Date() })
      .where(
        and(
          eq(profile.connectionId, row.id),
          eq(profile.organizationId, w.organizationId),
          isNull(profile.archivedAt),
        ),
      );
  await w.tx
    .update(modelConnection)
    .set({ removedAt: new Date(), enabled: false, secretId: null })
    .where(eq(modelConnection.id, row.id));
  if (row.secretId) await deleteSecret(w.tx, w.organizationId, row.secretId);
  await w.audit(by, "model_connection.remove", target(row), {
    archivedProfiles: used.map((p) => p.name),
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
  for (const row of rows) await drop(w, by, row, await profilesOf(w.tx, row));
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
      profiles: sql<number>`(select count(*)::int from ${profile} p where p.connection_id = ${modelConnection.id} and p.archived_at is null)`,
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
  return rows.map(({ row, owner, profiles }) => {
    const steps = connectionSteps(principal, row);
    const { provider, harness, wires, baseUrl, models, secretId } = row;
    return {
      id: row.id,
      name: row.name,
      credentialKind: row.credentialKind,
      owner: row.ownerUserId ? { id: row.ownerUserId, name: owner ?? "Former member" } : null,
      enabled: row.enabled,
      profiles,
      steps,
      problem: row.problem,
      checkedAt: row.checkedAt?.toISOString() ?? null,
      settings: steps.includes("update")
        ? { provider, harness, wires, baseUrl, hasSecret: secretId !== null, models }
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

// --------------------------------------------------------------- profiles

const isPersonal = (connection: Pick<Connection, "credentialKind"> | null) =>
  connection?.credentialKind === "person";
type Chosen = { profile: Profile; connection: Connection | null };

async function requireProfile(w: Write, p: Principal, id: string): Promise<Chosen> {
  const [found] = await w.tx
    .select({ profile, connection: modelConnection })
    .from(profile)
    .leftJoin(modelConnection, eq(modelConnection.id, profile.connectionId))
    .where(and(eq(profile.id, id), eq(profile.organizationId, w.organizationId)))
    .for("update", { of: profile });
  if (!found) throw notFound("agent");
  if (isPersonal(found.connection)) {
    if (!isOwn(p, found.connection!)) throw notFound("agent");
  } else requireCan(p, "manageProfiles");
  return found;
}
/** Checks that harness, connection, models and options fit, and that the person may join them. */
async function checkProfile(
  w: Write,
  now: Principal,
  input: z.output<typeof profileInput>,
  id?: string,
): Promise<{ row: z.output<typeof profileInput>; connection: Connection | null }> {
  const { label } = harnesses[input.harness];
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
    connection && (isPersonal(connection) ? isOwn(now, connection) : can(now, "manageProfiles"));
  if (input.connectionId && !visible) throw notFound("model connection");
  if (!isPersonal(connection ?? null)) requireCan(now, "manageProfiles");

  const known = harnessOptions[input.harness];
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
    profileProblem(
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
  input: z.output<typeof profileInput>,
): Promise<z.output<typeof profileInput>> {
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
        can(now, "manageProfiles")
          ? ne(modelConnection.credentialKind, "person")
          : eq(modelConnection.ownerUserId, now.kind === "person" ? now.userId : ""),
      ),
    );
  const model = (row: Connection) => input.model ?? row.models[0]?.id ?? null;
  const fitting = rows.filter(
    (row) => !profileProblem({ ...input, model: model(row), archivedAt: null }, row),
  );
  const { label } = harnesses[input.harness];
  if (!fitting.length && !rows.length) requireCan(now, "manageProfiles");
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
const profileTarget = (id: string, name: string) => ({ kind: "profile", id, name });

export function createProfile(
  hub: Hub,
  principal: Principal,
  raw: z.input<typeof profileInput>,
): Promise<string> {
  const input = profileInput.parse(raw);
  return settings(hub, principal, async (w, now) => {
    const { row } = await checkProfile(w, now, await connected(w, now, input));
    const id = newId("prof");
    await w.tx.insert(profile).values({ id, organizationId: w.organizationId, ...row });
    await requirePrices(w);
    await w.audit(actor(now), "profile.create", profileTarget(id, row.name), row);
    await changed(w, id);
    return id;
  }).catch(unique("profile"));
}
export function updateProfile(
  hub: Hub,
  principal: Principal,
  id: string,
  raw: z.input<typeof profileInput>,
): Promise<void> {
  const input = profileInput.parse(raw);
  return settings(hub, principal, async (w, now) => {
    const before = await requireProfile(w, now, id);
    if (before.connection && !input.connectionId)
      throw new ShiftError("invalid", "Choose where this agent gets its models.");
    const { row, connection } = await checkProfile(w, now, input, id);
    if (isPersonal(before.connection) !== isPersonal(connection))
      throw new ShiftError(
        "invalid",
        "A shared agent and a personal one do not turn into each other. Create another agent.",
      );
    await w.tx.update(profile).set(row).where(eq(profile.id, id));
    await requirePrices(w);
    await w.audit(actor(now), "profile.update", profileTarget(id, row.name), row);
    await changed(w, id);
  }).catch(unique("profile"));
}
export const setProfileArchived = (
  hub: Hub,
  principal: Principal,
  id: string,
  archived: boolean,
): Promise<void> =>
  settings(hub, principal, async (w, now) => {
    const found = await requireProfile(w, now, id);
    if ((found.profile.archivedAt !== null) === archived) return;
    if (archived) {
      const [projects] = await w.tx
        .select({ n: sql<number>`count(*)::int` })
        .from(project)
        .where(
          and(
            eq(project.organizationId, w.organizationId),
            isNull(project.archivedAt),
            or(
              eq(project.defaultProfileId, id),
              sql`${project.policy}->>'reviewProfileId' = ${id}`,
            ),
          ),
        );
      const [schedules] = await w.tx
        .select({ n: sql<number>`count(*)::int` })
        .from(schedule)
        .where(
          and(
            eq(schedule.organizationId, w.organizationId),
            eq(schedule.profileId, id),
            eq(schedule.enabled, true),
          ),
        );
      const [leads] = await w.tx
        .select({ n: sql<number>`count(*)::int` })
        .from(profile)
        .where(
          and(
            eq(profile.organizationId, w.organizationId),
            isNull(profile.archivedAt),
            sql`${profile.helpers} ? ${id}`,
          ),
        );
      const users = [
        leads!.n && `${leads!.n} profile${leads!.n > 1 ? "s" : ""}`,
        projects!.n && `${projects!.n} project${projects!.n > 1 ? "s" : ""}`,
        schedules!.n && `${schedules!.n} schedule${schedules!.n > 1 ? "s" : ""}`,
      ].filter(Boolean);
      if (users.length)
        throw new ShiftError(
          "conflict",
          `${users.join(" and ")} still use ${found.profile.name}. Choose another agent there first.`,
        );
    } else
      invalid(
        profileProblem(
          { ...found.profile, archivedAt: null },
          found.connection && { ...found.connection, enabled: found.connection.removedAt === null },
        ),
      );
    await w.tx
      .update(profile)
      .set({ archivedAt: archived ? new Date() : null })
      .where(eq(profile.id, id));
    if (!archived) await requirePrices(w);
    await w.audit(
      actor(now),
      archived ? "profile.archive" : "profile.restore",
      profileTarget(id, found.profile.name),
    );
    await changed(w, id);
  }).catch(unique("profile"));

/** Whoever can start work somewhere, or set up the project it starts in, may see what to start it with. */
async function requireStarter(hub: Hub, p: Principal): Promise<void> {
  if (can(p, "manageProfiles") || can(p, "createProject")) return;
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

export async function listProfiles(
  hub: Hub,
  principal: Principal,
  archived = false,
  projectId?: string,
  scheduled = false,
): Promise<ProfileView[]> {
  await requireStarter(hub, principal);
  const manages = can(principal, "manageProfiles");
  const own = principal.kind === "person" ? principal.userId : "";
  const target = projectId ? await requireProject(hub.db, principal, projectId, "startJob") : null;
  const [rows, check] = await Promise.all([
    hub.db
      .select({ profile, connection: modelConnection, owner: user.name })
      .from(profile)
      .leftJoin(modelConnection, eq(modelConnection.id, profile.connectionId))
      .leftJoin(user, eq(user.id, modelConnection.ownerUserId))
      .where(
        and(
          eq(profile.organizationId, principal.organizationId),
          archived ? isNotNull(profile.archivedAt) : isNull(profile.archivedAt),
          manages
            ? undefined
            : or(
                isNull(profile.connectionId),
                ne(modelConnection.credentialKind, "person"),
                eq(modelConnection.ownerUserId, own),
              ),
        ),
      )
      .orderBy(asc(sql`lower(${profile.name})`)),
    availability(hub.db, principal.organizationId, target ? [target.id] : []),
  ]);
  return rows.map(({ profile: p, connection, owner }) => {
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
        { profile: p, connection },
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
export async function readProfile(
  hub: Hub,
  principal: Principal,
  id: string,
): Promise<ProfileView> {
  const all = await listProfiles(hub, principal);
  const found =
    all.find((p) => p.id === id) ??
    (await listProfiles(hub, principal, true)).find((p) => p.id === id);
  if (!found) throw notFound("agent");
  return found;
}
