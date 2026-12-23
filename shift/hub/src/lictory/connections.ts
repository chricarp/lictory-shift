import { jobMachine } from "@lictory/shift-contracts";
import {
  connectLictory,
  type lictoryProject,
  type lictoryRepositories,
  type LictoryConnection,
} from "@lictory/shift-contracts/lictory";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { z } from "zod";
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
import { deleteSecret, storeSecret } from "../domain/secrets.ts";
import { fleet, shiftId } from "./fleet.ts";
import { nowhere } from "./git.ts";
import { post, registered } from "./protocol.ts";
import { closeSessions } from "./sessions.ts";

export type Config = {
  url: string;
  runnerId: string;
  runnerName: string;
  organizationId: string;
  organizationName?: string;
  /** What Lictory may send work for: `host/owner/name` or `host/owner/*`. Null: anything. */
  repositories: string[] | null;
  lastSeenAt: string | null;
  pollMs?: number;
};
export type Link = typeof connection.$inferSelect;
export const configOf = (link: Link) => link.config as Config;
export const scope = (org: string, id: string) =>
  and(eq(connection.organizationId, org), eq(connection.kind, "lictory"), eq(connection.id, id));

/** Whether an allow-list lets Lictory send work for a repository, by its `address`. */
export const allows = ({ repositories }: Pick<Config, "repositories">, key: string) =>
  repositories === null ||
  repositories.some((r) =>
    r.endsWith("/*") ? key.toLowerCase().startsWith(r.slice(0, -1)) : key.toLowerCase() === r,
  );

/** One name for a repository however its address is written, or null for what is none. */
export function address(raw: string) {
  const u = URL.parse(raw.replace(/^[\w.-]+@([\w.-]+):([\w./~-]+)$/, "ssh://$1/$2"));
  if (
    !u ||
    !["https:", "ssh:", "http:"].includes(u.protocol) ||
    u.password ||
    u.search ||
    u.hash ||
    (u.username && u.protocol !== "ssh:")
  )
    return null;
  const path = u.pathname.replace(/\/$/, "").replace(/\.git$/, "");
  if (!/^\/[\w.~-]+(?:\/[\w.~-]+)+$/.test(path)) return null;
  return u.host + (u.hostname === "github.com" ? path.toLowerCase() : path);
}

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
  const runs = await fleet(hub, hub.db, p.organizationId);
  return links.map((row) => {
    const c = configOf(row);
    return {
      id: row.id,
      name: row.name,
      url: c.url,
      runnerId: c.runnerId,
      runnerName: c.runnerName,
      organizationId: c.organizationId,
      organizationName: c.organizationName ?? null,
      health: !row.secretId
        ? "disconnected"
        : row.problem
          ? "offline"
          : !c.lastSeenAt
            ? "connecting"
            : Date.now() - Date.parse(c.lastSeenAt) > 60_000
              ? "offline"
              : "online",
      lastSeenAt: c.lastSeenAt,
      problem: row.problem,
      repositories: c.repositories,
      agents: runs.offers(row.id, c).agents.map((a) => ({ ...a, harness: shiftId(a.harness) })),
      projects: runs.projects
        .filter((t) => t.lictoryConnectionId === row.id && t.cloneUrl !== nowhere(hub))
        .map((t) => ({ id: t.id, name: t.name, repository: address(t.cloneUrl) ?? t.repository })),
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

export async function enroll(
  hub: Hub,
  p: Principal,
  raw: z.input<typeof connectLictory> | { id: string; token: string },
) {
  const org = p.organizationId;
  const previous = await write(hub, org, async (w) => {
    await admin(w, p);
    if ("id" in raw) {
      const row = await linkById(w.tx, org, raw.id);
      if (row.secretId) throw new ShiftError("conflict", "Disconnect the current runner first.");
      return row;
    }
    const input = connectLictory.parse(raw);
    const [existing] = await w.tx
      .select({ id: connection.id })
      .from(connection)
      .where(and(eq(connection.organizationId, org), eq(connection.name, input.name)));
    if (existing) throw new ShiftError("conflict", "Choose a different connection name.");
    return null;
  });
  const old = previous && configOf(previous);
  const { name, token, url, repositories } =
    previous && old ? { ...old, name: previous.name, token: raw.token } : connectLictory.parse(raw);
  const base = origin(url);
  if (base.startsWith("http://") && !hub.config.SHIFT_LOCAL_REPOSITORIES)
    throw new ShiftError("invalid", "Use HTTPS for the Lictory server.");
  const report = (await fleet(hub, hub.db, org)).report(0);
  const grant = await post(base, null, "/register", { ...report, token, name }, registered).catch(
    () => {
      throw new ShiftError(
        "unavailable",
        "Lictory did not accept the token. Check the address, and create a new token there: each works once.",
      );
    },
  );
  if (!grant.fleets)
    throw new ShiftError(
      "invalid",
      "This Lictory server is too old for a fleet. Update it, revoke this runner there and connect again.",
    );
  if (grant.personal || (old && old.organizationId !== grant.organizationId))
    throw new ShiftError(
      "invalid",
      "Revoke this runner in Lictory and use an organization token for the correct organization.",
    );
  const id = previous?.id ?? newId("lic");
  return write(hub, org, async (w) => {
    const now = await admin(w, p);
    const config: Config = {
      url: base,
      runnerId: grant.runnerId,
      runnerName: grant.name,
      organizationId: grant.organizationId,
      ...(grant.organizationName && { organizationName: grant.organizationName }),
      repositories,
      lastSeenAt: null,
    };
    const secretId = await storeSecret(w.tx, hub.config, org, "lictory:" + id, grant.credential);
    const values = { config, secretId, problem: null, runnerOwner: null, runnerUntil: null };
    const inserted = previous
      ? await w.tx
          .update(connection)
          .set(values)
          .where(and(scope(org, id), isNull(connection.secretId)))
          .returning({ id: connection.id })
      : await w.tx
          .insert(connection)
          .values({ id, organizationId: org, kind: "lictory", name, ...values })
          .onConflictDoNothing()
          .returning({ id: connection.id });
    if (!inserted.length)
      throw new ShiftError(
        "conflict",
        "The connection changed. Revoke the extra runner in Lictory.",
      );
    await w.audit(
      actor(now),
      previous ? "lictory.reconnect" : "lictory.connect",
      { id, kind: "connection", name },
      { runnerId: grant.runnerId, repositories },
    );
    await w.notify("settings", id);
    return { id };
  });
}

export async function disconnect(hub: Hub, p: Principal, id: string) {
  return write(hub, p.organizationId, async (w) => {
    const now = await admin(w, p);
    const row = await linkById(w.tx, w.organizationId, id, true);
    await disable(w, row, actor(now), "Disconnected. Connect again with a new token.");
  });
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

export const allowRepositories = (
  hub: Hub,
  p: Principal,
  id: string,
  { repositories }: z.output<typeof lictoryRepositories>,
) =>
  write(hub, p.organizationId, async (w) => {
    const now = await admin(w, p);
    const link = await linkById(w.tx, w.organizationId, id, true);
    await w.tx
      .update(connection)
      .set({ config: { ...configOf(link), repositories } })
      .where(scope(w.organizationId, id));
    await w.audit(
      actor(now),
      "lictory.repositories",
      { id, kind: "connection", name: link.name },
      { repositories },
    );
    await w.notify("settings", id);
  });

/** Hands a project of Shift's own over to Lictory, with its environment and limits, or takes it back. */
export const setManaged = (
  hub: Hub,
  p: Principal,
  id: string,
  { projectId, managed }: z.output<typeof lictoryProject>,
) =>
  write(hub, p.organizationId, async (w) => {
    const now = await admin(w, p);
    await linkById(w.tx, w.organizationId, id, true);
    await w.tx
      .select({ id: project.id })
      .from(project)
      .where(own(project, w.organizationId, projectId))
      .for("update");
    const target = await requireProject(w.tx, now, projectId, "manageProject");
    if (target.lictoryConnectionId && target.lictoryConnectionId !== id)
      throw new ShiftError("conflict", "Another Lictory connection runs this project.");
    if (managed === (target.lictoryConnectionId !== null)) return;
    if (managed) {
      const key = address(target.cloneUrl);
      if (!key) throw new ShiftError("invalid", "Lictory needs a repository with a web address.");
      const others = await w.tx
        .select({ name: project.name, cloneUrl: project.cloneUrl })
        .from(project)
        .where(
          and(eq(project.organizationId, w.organizationId), eq(project.lictoryConnectionId, id)),
        );
      const taken = others.find((t) => address(t.cloneUrl) === key);
      if (taken)
        throw new ShiftError(
          "conflict",
          `Lictory already works on this repository in ${taken.name}.`,
        );
    }
    const [busy] = await w.tx
      .select({ id: job.id })
      .from(job)
      .where(
        and(
          eq(job.organizationId, w.organizationId),
          eq(job.projectId, target.id),
          inArray(job.state, [...jobMachine.steps.cancel.from]),
        ),
      )
      .limit(1);
    if (busy)
      throw new ShiftError("conflict", "Wait for the project's active jobs, or cancel them first.");
    await w.tx
      .update(project)
      .set({ lictoryConnectionId: managed ? id : null })
      .where(own(project, w.organizationId, target.id));
    await w.audit(
      actor(now),
      managed ? "lictory.map" : "lictory.unmap",
      { kind: "project", id: target.id },
      { connectionId: id },
    );
    await w.notify("project", target.id, target.id);
    await w.notify("settings", id);
  });
