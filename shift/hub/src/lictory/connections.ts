import { jobMachine } from "@lictory/shift-contracts";
import type {
  checkLictory,
  connectLictory,
  LictoryConnection,
  lictoryProject,
  lictoryRepositories,
} from "@lictory/shift-contracts/lictory";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { Executor } from "../db/client.ts";
import { connection, job, project } from "../db/schema.ts";
import { actor, refresh, requireCan, requireProject, type Principal } from "../domain/access.ts";
import {
  newId,
  notFound,
  own,
  ShiftError,
  write,
  type Actor,
  type Hub,
  type Write,
} from "../domain/core.ts";
import { deleteSecret, readSecret, storeSecret } from "../domain/secrets.ts";
import { fleet } from "./fleet.ts";
import { nowhere } from "./git.ts";
import { letGo, makeListed } from "./projects.ts";
import { post, registered, registration, RunnerError } from "./protocol.ts";
import { address, allows, names } from "./repositories.ts";
import { closeSessions } from "./sessions.ts";

export type Config = {
  url: string;
  runnerId: string;
  runnerName: string;
  organizationId: string;
  organizationName: string;
  /** What Lictory may send work for: `host/owner/name` or `host/owner/*`. */
  repositories: string[];
  /** Who connected it. */
  connectedBy: string | null;
  lastSeenAt: string | null;
};
export type Link = typeof connection.$inferSelect;
export const configOf = (link: Link) => link.config as Config;
export const listOf = (link: Link) => ({ ...configOf(link), id: link.id });
export const scope = (org: string, id: string) =>
  and(eq(connection.organizationId, org), eq(connection.kind, "lictory"), eq(connection.id, id));

async function admin(w: Write, p: Principal) {
  const now = await refresh(w.tx, p);
  requireCan(now, "manageConnections");
  return now;
}

async function linkById(tx: Executor, org: string, id: string, lock = false) {
  const query = tx.select().from(connection).where(scope(org, id));
  const [row] = await (lock ? query.for("update") : query);
  if (!row) throw notFound("connection");
  return row;
}

export async function listConnections(hub: Hub, p: Principal): Promise<LictoryConnection[]> {
  requireCan(p, "manageConnections");
  const links = await hub.db
    .select()
    .from(connection)
    .where(and(eq(connection.organizationId, p.organizationId), eq(connection.kind, "lictory")));
  if (!links.length) return [];
  const [runs, working] = await Promise.all([
    fleet(hub, hub.db, p.organizationId),
    hub.db
      .selectDistinct({ id: job.projectId })
      .from(job)
      .where(
        and(
          eq(job.organizationId, p.organizationId),
          inArray(job.state, [...jobMachine.steps.cancel.from]),
        ),
      ),
  ]);
  const busy = new Set(working.map((t) => t.id));
  return links.map((row) => {
    const link = listOf(row);
    const placed = runs.projects.flatMap((t) => {
      const key = address(t.cloneUrl);
      const managed = t.lictoryConnectionId === row.id;
      return key && allows(link, key) && t.cloneUrl !== nowhere(hub)
        ? [{ key, project: { id: t.id, name: t.name, managed, busy: busy.has(t.id) } }]
        : [];
    });
    const at = (key: string) =>
      placed
        .filter((t) => t.key.toLowerCase() === key)
        .toSorted((a, b) => +b.project.managed - +a.project.managed)[0]?.project ?? null;
    return {
      id: row.id,
      name: row.name,
      url: link.url,
      runnerId: link.runnerId,
      runnerName: link.runnerName,
      organizationId: link.organizationId,
      organizationName: link.organizationName,
      health: !row.secretId
        ? "disconnected"
        : row.problem
          ? "offline"
          : !link.lastSeenAt
            ? "connecting"
            : Date.now() - Date.parse(link.lastSeenAt) > 60_000
              ? "offline"
              : "online",
      lastSeenAt: link.lastSeenAt,
      problem: row.problem,
      repositories: [
        ...link.repositories.map((key) => ({ address: key, listed: true, project: at(key) })),
        ...placed
          .filter((t) => t.project.managed && !names(link, t.key))
          .toSorted((a, b) => a.key.localeCompare(b.key))
          .map((t) => ({ address: t.key, listed: false, project: t.project })),
      ],
      agents: runs.offers(link).agents,
    };
  });
}

function origin(raw: string) {
  const u = new URL(raw);
  if (
    (u.protocol !== "https:" &&
      !(u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname))) ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    u.pathname !== "/"
  )
    throw new ShiftError("invalid", "Enter the HTTPS origin of the Lictory server.");
  return u.origin;
}

/** Why Lictory could not be asked about a token. */
function refusal(e: unknown): never {
  if (!(e instanceof RunnerError)) throw e;
  const kind = e.kind === "unavailable" ? "unavailable" : "invalid";
  if (e.kind === "revoked")
    throw new ShiftError(
      kind,
      "Lictory did not accept the token. Create a new one there: each works once.",
    );
  if (e.why === "refused" || e.why === "answer")
    throw new ShiftError(
      "invalid",
      "This is no Lictory server, or one too old for Shift. Update it, or check the address.",
    );
  throw new ShiftError(kind, e.message);
}
/** What a token is for. Nothing is registered yet, so that a refusal leaves no runner behind. */
async function lookUp(hub: Hub, { url, token }: z.output<typeof checkLictory>, back?: Link) {
  const base = origin(url);
  if (base.startsWith("http://") && !hub.config.SHIFT_LOCAL_REPOSITORIES)
    throw new ShiftError("invalid", "Use HTTPS for the Lictory server.");
  const found = await post(base, null, "/registration", { token }, registration).catch(refusal);
  if (found.personal)
    throw new ShiftError(
      "invalid",
      "This token is for one person's own runner. Create one under the organization's runners.",
    );
  if (back && configOf(back).organizationId !== found.organizationId)
    throw new ShiftError(
      "invalid",
      `This token is from ${found.organizationName}. Create one in ${configOf(back).organizationName}.`,
    );
  return { ...found, url: base };
}

const linksOf = (tx: Executor, org: string) =>
  tx
    .select()
    .from(connection)
    .where(and(eq(connection.organizationId, org), eq(connection.kind, "lictory")));
type Found = Awaited<ReturnType<typeof lookUp>>;
async function requireNew(tx: Executor, org: string, { url, organizationId }: Found) {
  const same = (await linksOf(tx, org)).find(
    (l) => configOf(l).url === url && configOf(l).organizationId === organizationId,
  );
  if (same)
    throw new ShiftError(
      "conflict",
      same.secretId
        ? `${same.name} is connected already.`
        : `${same.name} was connected before. Reconnect it with this token.`,
    );
}

export async function check(hub: Hub, p: Principal, input: z.output<typeof checkLictory>) {
  await write(hub, p.organizationId, (w) => admin(w, p));
  const found = await lookUp(hub, input);
  await requireNew(hub.db, p.organizationId, found);
  const linked = found.repositories.flatMap((r) => address(r.url)?.toLowerCase() ?? []);
  return {
    organizationName: found.organizationName,
    repositories: [...new Set(linked)].slice(0, 200),
  };
}

const register = async (hub: Hub, org: string, url: string, token: string) =>
  post(
    url,
    null,
    "/register",
    { ...(await fleet(hub, hub.db, org)).report(0), token, name: "Lictory Shift" },
    registered,
  ).catch(refusal);
/** Ends a runner in Lictory too. A server that cannot be reached shows it as offline. */
const revoke = (url: string, credential: string) =>
  post(url, credential, "/revoke", {}, z.unknown()).catch(() => {});

export async function connect(hub: Hub, p: Principal, input: z.output<typeof connectLictory>) {
  const org = p.organizationId;
  await write(hub, org, (w) => admin(w, p));
  const found = await lookUp(hub, input);
  await requireNew(hub.db, org, found);
  const grant = await register(hub, org, found.url, input.token);
  return save(hub, p, found.url, grant, async (w, now, secret) => {
    await requireNew(w.tx, org, found);
    const id = newId("lic");
    const config: Config = {
      url: found.url,
      runnerId: grant.runnerId,
      runnerName: grant.name,
      organizationId: grant.organizationId,
      organizationName: grant.organizationName,
      repositories: input.repositories,
      connectedBy: now.kind === "person" ? now.userId : null,
      lastSeenAt: null,
    };
    const secretId = await secret(id);
    const plain = grant.organizationName.slice(0, 80) || "Lictory";
    const taken = await w.tx
      .select({ name: connection.name })
      .from(connection)
      .where(eq(connection.organizationId, org));
    const name = [plain, `${plain} (${new URL(found.url).host})`, `${plain} (${id})`].find(
      (one) => !taken.some((t) => t.name === one),
    )!;
    await w.tx
      .insert(connection)
      .values({ id, organizationId: org, kind: "lictory", name, config, secretId });
    await makeListed(hub, w, { ...config, id }, actor(now), found.repositories);
    return { id, name, action: "lictory.connect" };
  });
}

export async function reconnect(hub: Hub, p: Principal, id: string, token: string) {
  const org = p.organizationId;
  const row = await write(hub, org, async (w) => {
    await admin(w, p);
    return linkById(w.tx, org, id);
  });
  if (row.secretId) throw new ShiftError("conflict", "Disconnect it first.");
  const { url } = await lookUp(hub, { url: configOf(row).url, token }, row);
  const grant = await register(hub, org, url, token);
  return save(hub, p, url, grant, async (w, _, secret) => {
    const latest = await linkById(w.tx, org, id, true);
    if (latest.secretId) throw new ShiftError("conflict", "Someone has just reconnected it.");
    await w.tx
      .update(connection)
      .set({
        config: { ...configOf(latest), runnerId: grant.runnerId, runnerName: grant.name },
        secretId: await secret(id),
        problem: null,
        runnerOwner: null,
        runnerUntil: null,
      })
      .where(scope(org, id));
    return { id, name: latest.name, action: "lictory.reconnect" };
  });
}

/** Keeps what a registration gave. If that fails, no one could ever use the runner, so it ends. */
async function save(
  hub: Hub,
  p: Principal,
  url: string,
  grant: z.output<typeof registered>,
  run: (
    w: Write,
    now: Principal,
    secret: (id: string) => Promise<string>,
  ) => Promise<{ id: string; name: string; action: string }>,
) {
  const org = p.organizationId;
  try {
    return await write(hub, org, async (w) => {
      const now = await admin(w, p);
      const { id, name, action } = await run(w, now, (id) =>
        storeSecret(w.tx, hub.config, org, "lictory:" + id, grant.credential),
      );
      await w.audit(
        actor(now),
        action,
        { id, kind: "connection", name },
        { runnerId: grant.runnerId },
      );
      await w.notify("settings", id);
      return { id };
    });
  } catch (error) {
    await revoke(url, grant.credential);
    throw error;
  }
}

export async function disconnect(hub: Hub, p: Principal, id: string) {
  const ended = await write(hub, p.organizationId, async (w) => {
    const now = await admin(w, p);
    const row = await linkById(w.tx, w.organizationId, id, true);
    if (!row.secretId) return null;
    const credential = await readSecret(
      w.tx,
      hub.config,
      w.organizationId,
      "lictory:" + id,
      row.secretId,
    );
    await disable(w, row, actor(now), "Disconnected. Connect again with a new token.");
    return { url: configOf(row).url, credential };
  });
  if (ended) await revoke(ended.url, ended.credential);
}

export async function disable(w: Write, row: Link, by: Actor, problem: string) {
  if (!row.secretId) return;
  await closeSessions(w, row.id, problem);
  await w.tx
    .update(connection)
    .set({ secretId: null, runnerOwner: null, runnerUntil: null, problem })
    .where(scope(w.organizationId, row.id));
  await deleteSecret(w.tx, w.organizationId, row.secretId);
  await w.notify("settings", row.id);
  await w.audit(by, "lictory.disconnect", { kind: "connection", id: row.id });
}

async function setList(w: Write, link: Link, repositories: string[], by: Actor) {
  await w.tx
    .update(connection)
    .set({ config: { ...configOf(link), repositories } })
    .where(scope(w.organizationId, link.id));
  await w.audit(
    by,
    "lictory.repositories",
    { id: link.id, kind: "connection", name: link.name },
    { repositories },
  );
  await w.notify("settings", link.id);
  return { ...listOf(link), repositories };
}

export const allowRepositories = (
  hub: Hub,
  p: Principal,
  id: string,
  { repositories }: z.output<typeof lictoryRepositories>,
) =>
  write(hub, p.organizationId, async (w) => {
    const now = await admin(w, p);
    const link = await linkById(w.tx, w.organizationId, id, true);
    const list = await setList(w, link, [...new Set(repositories)], actor(now));
    await makeListed(hub, w, list, actor(now));
    await letGo(hub, w, list, actor(now));
  });

/** Hands a project of Shift's own over to Lictory, with its environment and limits. */
export const handOver = (
  hub: Hub,
  p: Principal,
  id: string,
  { projectId }: z.output<typeof lictoryProject>,
) =>
  write(hub, p.organizationId, async (w) => {
    const now = await admin(w, p);
    const org = w.organizationId;
    const link = await linkById(w.tx, org, id, true);
    await w.tx
      .select({ id: project.id })
      .from(project)
      .where(own(project, org, projectId))
      .for("no key update");
    const target = await requireProject(w.tx, now, projectId, "manageProject");
    if (target.lictoryConnectionId)
      throw new ShiftError("conflict", "Lictory runs this project already.");
    const key = address(target.cloneUrl)?.toLowerCase();
    if (!key) throw new ShiftError("invalid", "Lictory needs a repository with a web address.");
    const others = await w.tx
      .select({ name: project.name, cloneUrl: project.cloneUrl })
      .from(project)
      .where(and(eq(project.organizationId, org), eq(project.lictoryConnectionId, id)));
    const taken = others.find((t) => address(t.cloneUrl)?.toLowerCase() === key);
    if (taken)
      throw new ShiftError(
        "conflict",
        `Lictory already works on this repository in ${taken.name}.`,
      );
    const [busy] = await w.tx
      .select({ id: job.id })
      .from(job)
      .where(
        and(
          eq(job.organizationId, org),
          eq(job.projectId, target.id),
          inArray(job.state, [...jobMachine.steps.cancel.from]),
        ),
      )
      .limit(1);
    if (busy)
      throw new ShiftError("conflict", "Wait for the project's active jobs, or cancel them first.");
    const { repositories } = configOf(link);
    if (!repositories.includes(key)) await setList(w, link, [...repositories, key], actor(now));
    await w.tx
      .update(project)
      .set({ lictoryConnectionId: id })
      .where(own(project, org, target.id));
    await w.audit(
      actor(now),
      "lictory.map",
      { kind: "project", id: target.id },
      { connectionId: id },
    );
    await w.notify("project", target.id, target.id);
    await w.notify("settings", id);
  });
