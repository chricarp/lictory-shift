import { jobMachine } from "@lictory/shift-contracts";
import { connectLictory, type LictoryConnection } from "@lictory/shift-contracts/lictory";
import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import type { z } from "zod";
import type { Executor } from "../db/client.ts";
import { connection, job, project } from "../db/schema.ts";
import {
  actor,
  readableProjects,
  refresh,
  requireCan,
  requireProject,
  type Principal,
  type ProjectRow,
} from "../domain/access.ts";
import {
  newId,
  notFound,
  ShiftError,
  write,
  type Actor,
  type Hub,
  type Write,
} from "../domain/core.ts";
import { deleteSecret, storeSecret } from "../domain/secrets.ts";
import { fleet, shiftId, version } from "./fleet.ts";
import { post, registered } from "./protocol.ts";
import { closeSessions } from "./sessions.ts";

export type Config = {
  url: string;
  runnerId: string;
  runnerName: string;
  organizationId: string;
  organizationName?: string;
  autoMap: boolean;
  permitted: Record<string, string>;
  freeSlots: number;
  harnesses: string[];
  acceptedHarnesses?: string[];
  lastSeenAt: string | null;
  pollMs?: number;
};
export type Link = typeof connection.$inferSelect;
export const configOf = (link: Link) => link.config as Config;
export const scope = (org: string, id: string) =>
  and(eq(connection.organizationId, org), eq(connection.kind, "lictory"), eq(connection.id, id));
export const runnerActor = (id: string): Actor => ({ id, kind: "system", name: "Lictory" });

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
  return (
    (u.protocol === "http:" ? "http://" : "") +
    u.host +
    (u.hostname === "github.com" ? path.toLowerCase() : path)
  );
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
  const projects = await hub.db.select().from(project).where(readableProjects(p));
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
      personal: false,
      protocol: 1,
      version: version(hub.config),
      health: !row.secretId
        ? "disconnected"
        : row.problem
          ? "offline"
          : !c.lastSeenAt
            ? "connecting"
            : Date.now() - Date.parse(c.lastSeenAt) > 60_000
              ? "offline"
              : "online",
      freeSlots: c.freeSlots,
      harnesses: c.harnesses.map(shiftId),
      lastSeenAt: c.lastSeenAt,
      problem: row.problem,
      autoMap: c.autoMap,
      mappings: projects
        .filter((t) => t.lictoryConnectionId === row.id)
        .map((t) => ({ projectId: t.id, repository: t.cloneUrl })),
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
  const { name, token, url, autoMap } =
    previous && old
      ? { name: previous.name, token: raw.token, url: old.url, autoMap: old.autoMap }
      : connectLictory.parse(raw);
  const base = origin(url);
  if (base.startsWith("http://") && !hub.config.SHIFT_LOCAL_REPOSITORIES)
    throw new ShiftError("invalid", "Use HTTPS for the Lictory server.");
  const report = (await fleet(hub, hub.db, org)).report(0);
  const grant = await post(base, null, "/register", { ...report, token, name }, registered).catch(
    () => {
      throw new ShiftError(
        "unavailable",
        "Registration failed. Check the Lictory address and create a fresh organization runner token.",
      );
    },
  );
  if (grant.personal || (old && old.organizationId !== grant.organizationId))
    throw new ShiftError(
      "invalid",
      "Revoke this runner in Lictory and use an organization token for the correct organization.",
    );
  const id = previous?.id ?? newId("lic");
  return write(hub, org, async (w) => {
    const now = await admin(w, p);
    const permitted = previous
      ? configOf(await linkById(w.tx, org, previous.id, true)).permitted
      : {};
    if (autoMap && !old) {
      const candidates = await w.tx
        .select()
        .from(project)
        .where(
          and(
            readableProjects(now),
            eq(project.visibility, "organization"),
            isNull(project.archivedAt),
            isNull(project.lictoryConnectionId),
          ),
        );
      for (const row of candidates)
        if (row.policy.autonomy === "assist") permitted[row.id] = row.cloneUrl;
    }
    const config: Config = {
      url: base,
      runnerId: grant.runnerId,
      runnerName: grant.name,
      organizationId: grant.organizationId,
      ...(grant.organizationName && { organizationName: grant.organizationName }),
      autoMap,
      permitted,
      lastSeenAt: null,
      freeSlots: 0,
      harnesses: [],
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
      { runnerId: grant.runnerId, autoMap },
    );
    await w.notify("settings", id);
    return { id };
  });
}

export async function disconnect(hub: Hub, p: Principal, id: string) {
  return write(hub, p.organizationId, async (w) => {
    const now = await admin(w, p);
    const row = await linkById(w.tx, w.organizationId, id, true);
    await disable(w, row, actor(now), "Runner disconnected. Reconnect with a new token.");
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

export async function bind(w: Write, target: ProjectRow, id: string, mapped: boolean, by: Actor) {
  if (target.lictoryConnectionId && target.lictoryConnectionId !== id)
    throw new ShiftError("conflict", "Unmap the project from its current runner first.");
  if (mapped === Boolean(target.lictoryConnectionId)) return;
  if (mapped && (target.policy.autonomy !== "assist" || !address(target.cloneUrl)))
    throw new ShiftError(
      "invalid",
      "Use an HTTPS repository and switch the project to Assist first.",
    );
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
    throw new ShiftError(
      "conflict",
      "Wait for active jobs or stop them before changing the mapping.",
    );
  await w.tx
    .update(project)
    .set({ lictoryConnectionId: mapped ? id : null })
    .where(and(eq(project.organizationId, w.organizationId), eq(project.id, target.id)));
  await w.audit(
    by,
    mapped ? "lictory.map" : "lictory.unmap",
    { kind: "project", id: target.id },
    { connectionId: id },
  );
  await w.notify("project", target.id, target.id);
}

export async function mapProject(
  hub: Hub,
  p: Principal,
  id: string,
  projectId: string,
  mapped: boolean,
) {
  return write(hub, p.organizationId, async (w) => {
    const now = await admin(w, p);
    const link = await linkById(w.tx, p.organizationId, id, true);
    await w.tx
      .select({ id: project.id })
      .from(project)
      .where(and(eq(project.organizationId, p.organizationId), eq(project.id, projectId)))
      .for("update");
    const target = await requireProject(w.tx, now, projectId, "manageProject");
    const config = configOf(link);
    if (mapped) {
      const others = await w.tx
        .select()
        .from(project)
        .where(
          and(
            eq(project.organizationId, p.organizationId),
            eq(project.lictoryConnectionId, id),
            ne(project.id, projectId),
          ),
        );
      if (others.some((t) => address(t.cloneUrl) === address(target.cloneUrl)))
        throw new ShiftError("conflict", "Unmap the other project for this repository first.");
    }
    delete config.permitted[projectId];
    await w.tx.update(connection).set({ config }).where(scope(p.organizationId, id));
    await bind(w, target, id, mapped, actor(now));
  });
}
