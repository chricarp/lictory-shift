import { liveAttemptStates, nodeMachine, ONLINE_SECONDS } from "@lictory/shift-contracts";
import type { enrollRequest, enrollResponse } from "@lictory/shift-contracts/node-protocol";
import { and, asc, count, eq, gt, inArray, isNull, ne, sql } from "drizzle-orm";
import type { z } from "zod";
import type { Executor } from "../db/client.ts";
import { organization } from "../db/auth-schema.ts";
import { attempt, enrollmentToken, node, pool, profile, project } from "../db/schema.ts";
import { actor, can, loadPerson, refresh, requireCan, type Principal } from "./access.ts";
import {
  hash,
  newId,
  newSecret,
  notFound,
  requireStep,
  ShiftError,
  write,
  type Hub,
  type Write,
} from "./core.ts";
import { cancelLocked, endAttempt, lockJob } from "./jobs.ts";
import { ProtocolError, type NodeRow } from "./leases.ts";
import { bundleIn } from "./releases.ts";

const manage = <T>(
  hub: Hub,
  principal: Principal,
  run: (w: Write, by: ReturnType<typeof actor>) => Promise<T>,
) =>
  write(hub, principal.organizationId, async (w) => {
    const now = await refresh(w.tx, principal);
    requireCan(now, "manageFleet");
    return run(w, actor(now));
  });
async function requirePool(tx: Executor, organizationId: string, id: string) {
  const [row] = await tx
    .select()
    .from(pool)
    .where(and(eq(pool.id, id), eq(pool.organizationId, organizationId)))
    .for("update");
  if (!row) throw notFound("pool");
  return row;
}

export type PoolInput = { name: string; projectIds: string[] | null };
async function requireProjects(w: Write, ids: string[] | null) {
  if (!ids?.length) return;
  const [found] = await w.tx
    .select({ n: count() })
    .from(project)
    .where(and(eq(project.organizationId, w.organizationId), inArray(project.id, ids)));
  if (found!.n !== new Set(ids).size) throw notFound("project");
}
export const createPool = (hub: Hub, principal: Principal, input: PoolInput) =>
  manage(hub, principal, async (w, by) => {
    await requireProjects(w, input.projectIds);
    const id = newId("pool");
    const [row] = await w.tx
      .insert(pool)
      .values({ id, organizationId: w.organizationId, ...input })
      .onConflictDoNothing()
      .returning();
    if (!row) throw new ShiftError("conflict", "A pool with this name exists already.");
    await w.audit(
      by,
      "pool.create",
      { kind: "pool", id, name: input.name },
      { projectIds: input.projectIds },
    );
    await w.notify("node", id);
    return row;
  });
export const updatePool = (hub: Hub, principal: Principal, id: string, input: PoolInput) =>
  manage(hub, principal, async (w, by) => {
    await requirePool(w.tx, w.organizationId, id);
    await requireProjects(w, input.projectIds);
    await w.tx.update(pool).set(input).where(eq(pool.id, id));
    await w.audit(
      by,
      "pool.update",
      { kind: "pool", id, name: input.name },
      { projectIds: input.projectIds },
    );
    await w.notify("node", id);
    await w.notify("work", id);
  });
export const deletePool = (hub: Hub, principal: Principal, id: string) =>
  manage(hub, principal, async (w, by) => {
    const row = await requirePool(w.tx, w.organizationId, id);
    if (row.isDefault) throw new ShiftError("conflict", "The default pool cannot be removed.");
    const [nodes] = await w.tx
      .select({ n: count() })
      .from(node)
      .where(and(eq(node.poolId, id), ne(node.state, "removed")));
    if (nodes!.n) throw new ShiftError("conflict", "Move or remove this pool's nodes first.");
    const [used] = await w.tx
      .select({ n: count() })
      .from(profile)
      .where(and(eq(profile.poolId, id), isNull(profile.archivedAt)));
    if (used!.n)
      throw new ShiftError(
        "conflict",
        "Profiles still use this pool. Give them another one first.",
      );
    const [fallback] = await w.tx
      .select({ id: pool.id })
      .from(pool)
      .where(and(eq(pool.organizationId, w.organizationId), eq(pool.isDefault, true)));
    // Removed nodes and archived profiles stay for the history they appear in.
    await w.tx.update(node).set({ poolId: fallback!.id }).where(eq(node.poolId, id));
    await w.tx.update(profile).set({ poolId: null }).where(eq(profile.poolId, id));
    await w.tx.delete(pool).where(eq(pool.id, id));
    await w.audit(by, "pool.remove", { kind: "pool", id, name: row.name });
    await w.notify("node", id);
  });

/** A single-use token, valid for an hour, that lets one machine join a pool. Shown once. */
export const createEnrollment = (hub: Hub, principal: Principal, poolId: string) =>
  manage(hub, principal, async (w, by) => {
    const row = await requirePool(w.tx, w.organizationId, poolId);
    const token = newSecret("shiftjoin");
    const expiresAt = new Date(Date.now() + 3600_000);
    await w.tx.insert(enrollmentToken).values({
      id: newId("enr"),
      organizationId: w.organizationId,
      poolId,
      hash: hash(token),
      createdBy: by.id,
      expiresAt,
    });
    await w.audit(by, "node.invite", { kind: "pool", id: poolId, name: row.name });
    return { token, expiresAt };
  });

export async function enroll(
  hub: Hub,
  input: z.output<typeof enrollRequest>,
): Promise<z.output<typeof enrollResponse>> {
  const [found] = await hub.db
    .select()
    .from(enrollmentToken)
    .where(eq(enrollmentToken.hash, hash(input.token)));
  const refused = () =>
    new ProtocolError(
      "unauthorized",
      "This join token is not valid. It works once, for an hour. Create a new one under Fleet.",
    );
  if (!found) throw refused();
  return write(hub, found.organizationId, async (w) => {
    const [used] = await w.tx
      .update(enrollmentToken)
      .set({ usedAt: sql`now()` })
      .where(
        and(
          eq(enrollmentToken.id, found.id),
          isNull(enrollmentToken.usedAt),
          gt(enrollmentToken.expiresAt, sql`now()`),
        ),
      )
      .returning();
    if (!used) throw refused();
    const by = used.createdBy && (await loadPerson(w.tx, w.organizationId, used.createdBy, true));
    if (!by || !can(by, "manageFleet")) throw refused();
    const credential = newSecret("shiftnode");
    const nodeId = newId("node");
    await w.tx.insert(node).values({
      id: nodeId,
      organizationId: w.organizationId,
      poolId: used.poolId,
      name: input.name,
      credentialHash: hash(credential),
      machine: input.machine,
      lastSeenAt: new Date(),
    });
    await w.audit(
      { kind: "node", id: nodeId, name: input.name },
      "node.join",
      { kind: "node", id: nodeId, name: input.name },
      { invitedBy: used.createdBy, hostname: input.machine.hostname },
    );
    await w.notify("node", nodeId);
    const [names] = await w.tx
      .select({ organization: organization.name, pool: pool.name })
      .from(pool)
      .innerJoin(organization, eq(organization.id, pool.organizationId))
      .where(eq(pool.id, used.poolId));
    return { nodeId, credential, ...names! };
  });
}

export async function nodeByCredential(hub: Hub, credential: string): Promise<NodeRow> {
  const [row] = await hub.db
    .select()
    .from(node)
    .where(eq(node.credentialHash, hash(credential)));
  if (!row || !nodeMachine.allows(row.state, "remove"))
    throw new ProtocolError(
      "unauthorized",
      "This node's credential is not valid. The node was removed, or must join again.",
    );
  return row;
}

async function lockNode(w: Write, id: string) {
  const [row] = await w.tx
    .select()
    .from(node)
    .where(and(eq(node.id, id), eq(node.organizationId, w.organizationId)))
    .for("update");
  if (!row) throw notFound("node");
  return row;
}
/** draining finishes what runs. quarantined and removed stop it now; its jobs move to another node. */
export const setNode = (
  hub: Hub,
  principal: Principal,
  id: string,
  step: "drain" | "resume" | "quarantine" | "remove",
) =>
  manage(hub, principal, async (w, by) => {
    const running = await w.tx
      .select({ jobId: attempt.jobId })
      .from(attempt)
      .where(
        and(
          eq(attempt.nodeId, id),
          eq(attempt.organizationId, w.organizationId),
          inArray(attempt.state, [...liveAttemptStates]),
        ),
      );
    const stops = step === "quarantine" || step === "remove";
    // Jobs lock before nodes, as everywhere.
    if (stops) for (const { jobId } of running) await lockJob(w.tx, w.organizationId, jobId);
    const row = await lockNode(w, id);
    requireStep(nodeMachine, row.state, step);
    await w.tx.update(node).set({ state: nodeMachine.steps[step].to[0]! }).where(eq(node.id, id));
    // An expired lease is what the recovery sweep looks for.
    if (stops)
      await w.tx
        .update(attempt)
        .set({ leaseExpiresAt: sql`now() - interval '1 second'` })
        .where(and(eq(attempt.nodeId, id), inArray(attempt.state, [...liveAttemptStates])));
    await w.audit(
      by,
      `node.${step}`,
      { kind: "node", id, name: row.name },
      { running: running.length },
    );
    await w.notify("node", id);
    if (step === "resume") await w.notify("work", id);
    if (stops) await w.notify("sweep", id);
  });
export const moveNode = (
  hub: Hub,
  principal: Principal,
  id: string,
  input: { name: string; poolId: string },
) =>
  manage(hub, principal, async (w, by) => {
    await requirePool(w.tx, w.organizationId, input.poolId);
    const row = await lockNode(w, id);
    await w.tx.update(node).set(input).where(eq(node.id, id));
    await w.audit(
      by,
      "node.update",
      { kind: "node", id, name: input.name },
      { from: { name: row.name, poolId: row.poolId }, to: input },
    );
    await w.notify("node", id);
    await w.notify("work", id);
  });

export async function readFleet(hub: Hub, principal: Principal) {
  requireCan(principal, "readFleet");
  const pools = await hub.db
    .select()
    .from(pool)
    .where(eq(pool.organizationId, principal.organizationId))
    .orderBy(asc(pool.createdAt));
  const running = sql<number>`(select count(*)::int from attempt a where a.node_id = "node"."id" and a.state in ('assigned','running','waiting'))`;
  const nodes = await hub.db
    .select({
      id: node.id,
      name: node.name,
      poolId: node.poolId,
      state: node.state,
      machine: node.machine,
      lastSeenAt: node.lastSeenAt,
      lastError: node.lastError,
      createdAt: node.createdAt,
      running,
      online: sql<boolean>`${node.lastSeenAt} > now() - ${sql.raw(`interval '${ONLINE_SECONDS} seconds'`)}`,
    })
    .from(node)
    .where(and(eq(node.organizationId, principal.organizationId), ne(node.state, "removed")))
    .orderBy(asc(node.name));
  return {
    /** The version this hub gives to nodes. Null: it was started without one. */
    release: bundleIn(hub.config.SHIFT_NODE_BUNDLE)?.version ?? null,
    pools: pools.map(({ id, name, isDefault, projectIds }) => ({
      id,
      name,
      isDefault,
      projectIds,
    })),
    nodes: nodes.map((n) => ({ ...n, steps: nodeMachine.available(n.state) })),
  };
}

/** Stops everything the organization runs, now. Projects stay paused until someone resumes them. */
export const emergencyStop = (hub: Hub, principal: Principal) =>
  write(hub, principal.organizationId, async (w) => {
    const now = await refresh(w.tx, principal);
    requireCan(now, "manageOrganization");
    const by = actor(now);
    const paused = await w.tx
      .update(project)
      .set({ pausedAt: sql`now()` })
      .where(
        and(
          eq(project.organizationId, w.organizationId),
          isNull(project.pausedAt),
          isNull(project.archivedAt),
        ),
      )
      .returning({ id: project.id });
    const running = await w.tx
      .select({ jobId: attempt.jobId })
      .from(attempt)
      .where(
        and(
          eq(attempt.organizationId, w.organizationId),
          inArray(attempt.state, [...liveAttemptStates]),
        ),
      )
      .orderBy(asc(attempt.jobId));
    for (const { jobId } of running) {
      const row = await lockJob(w.tx, w.organizationId, jobId);
      if (["assigned", "running", "waiting"].includes(row.state))
        await cancelLocked(w, row, by, `Stopped with everything else by ${by.name}.`);
      else await endAttempt(w, row, "canceled");
    }
    await w.audit(
      by,
      "organization.stop",
      { kind: "organization", id: w.organizationId },
      { projects: paused.length, jobs: running.length },
    );
    for (const { id } of paused) await w.notify("project", id, id);
    return { projects: paused.length, jobs: running.length };
  });
