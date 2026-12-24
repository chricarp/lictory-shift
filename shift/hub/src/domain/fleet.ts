import {
  jobMachine,
  liveAttemptStates,
  nodeMachine,
  nodeReaches,
  nodeReachOf,
  ONLINE_SECONDS,
} from "@lictory/shift-contracts";
import type { enrollRequest, enrollResponse } from "@lictory/shift-contracts/node-protocol";
import { and, asc, count, eq, gt, inArray, isNull, ne, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";
import type { Executor } from "../db/client.ts";
import { organization } from "../db/auth-schema.ts";
import { tokenEnd } from "../auth/principal.ts";
import { organizationRules } from "./settings.ts";
import {
  apiToken,
  attempt,
  enrollmentToken,
  job,
  machineSignIn,
  node,
  pool,
  project,
} from "../db/schema.ts";
import { readVersions } from "./agent-versions.ts";
import { actor, can, loadPerson, refresh, requireCan, type Principal } from "./access.ts";
import {
  hash,
  logLine,
  newId,
  newSecret,
  notFound,
  requireStep,
  ShiftError,
  write,
  type Actor,
  type Hub,
  type Write,
  own,
} from "./core.ts";
import { lockJob, moveJob, saveJob, stopAttempt } from "./jobs.ts";
import { ProtocolError, type NodeRow } from "./leases.ts";
import { trialMachine } from "./trial.ts";
import { bundleIn } from "./releases.ts";

const manage = <T>(
  hub: Hub,
  principal: Principal,
  run: (w: Write, by: ReturnType<typeof actor>, now: Principal) => Promise<T>,
  service = false,
) =>
  write(hub, principal.organizationId, async (w) => {
    const now = await refresh(w.tx, principal);
    requireCan(now, service && now.kind === "service" ? "operateMachines" : "manageFleet");
    return run(w, actor(now), now);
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
    await w.tx
      .update(pool)
      .set(input)
      .where(own(pool, w.organizationId, id));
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
      .where(
        and(
          eq(node.organizationId, w.organizationId),
          eq(node.poolId, id),
          ne(node.state, "removed"),
        ),
      );
    if (nodes!.n) throw new ShiftError("conflict", "Move or remove this pool's machines first.");
    const [fallback] = await w.tx
      .select({ id: pool.id })
      .from(pool)
      .where(and(eq(pool.organizationId, w.organizationId), eq(pool.isDefault, true)));
    // Removed nodes stay for the history they appear in.
    await w.tx
      .update(node)
      .set({ poolId: fallback!.id })
      .where(and(eq(node.organizationId, w.organizationId), eq(node.poolId, id)));
    await w.tx.delete(pool).where(own(pool, w.organizationId, id));
    await w.audit(by, "pool.remove", { kind: "pool", id, name: row.name });
    await w.notify("node", id);
  });

/** A single-use token, valid for an hour, that lets one machine join a pool. Shown once. */
export const createEnrollment = (hub: Hub, principal: Principal, poolId: string) =>
  manage(
    hub,
    principal,
    async (w, by) => {
      const row = await requirePool(w.tx, w.organizationId, poolId);
      const token = newSecret("shiftjoin");
      const expiresAt = new Date(Date.now() + 3600_000);
      await w.tx.insert(enrollmentToken).values({
        id: newId("enr"),
        organizationId: w.organizationId,
        poolId,
        hash: hash(token),
        ...(by.kind === "service" ? { serviceId: by.id } : { createdBy: by.id }),
        expiresAt,
      });
      await w.audit(by, "machine.invite", { kind: "pool", id: poolId, name: row.name });
      return { token, expiresAt };
    },
    true,
  );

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
      "This join token is not valid. It works once, for an hour. Create a new one under Machines.",
    );
  if (!found) throw refused();
  return write(hub, found.organizationId, async (w) => {
    const [used] = await w.tx
      .update(enrollmentToken)
      .set({ usedAt: sql`now()` })
      .where(
        and(
          own(enrollmentToken, w.organizationId, found.id),
          isNull(enrollmentToken.usedAt),
          gt(enrollmentToken.expiresAt, sql`now()`),
        ),
      )
      .returning();
    if (!used) throw refused();
    let reach: NodeRow["reach"] = "organization";
    if (used.serviceId) {
      const [service] = await w.tx
        .select()
        .from(apiToken)
        .where(
          and(
            own(apiToken, w.organizationId, used.serviceId),
            isNull(apiToken.userId),
            isNull(apiToken.revokedAt),
          ),
        )
        .for("share");
      const { tokenMaxDays } = await organizationRules(w.tx, w.organizationId);
      if (
        !service ||
        !service.scopes.includes("machines:write") ||
        tokenEnd(service, tokenMaxDays).getTime() <= Date.now()
      )
        throw refused();
    } else {
      const by = used.createdBy && (await loadPerson(w.tx, w.organizationId, used.createdBy, true));
      if (!by || !can(by, "manageFleet")) throw refused();
      reach = nodeReachOf(by.role);
    }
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
      reach,
    });
    await w.audit(
      { kind: "machine", id: nodeId, name: input.name },
      "machine.join",
      { kind: "machine", id: nodeId, name: input.name },
      { invitedBy: used.createdBy ?? used.serviceId, hostname: input.machine.hostname, reach },
    );
    await w.notify("node", nodeId);
    const [names] = await w.tx
      .select({ organization: organization.name, pool: pool.name })
      .from(pool)
      .innerJoin(organization, eq(organization.id, pool.organizationId))
      .where(own(pool, w.organizationId, used.poolId));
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
      "This machine's credential is not valid. The machine was removed, or must join again.",
    );
  return row;
}

async function lockNode(w: Write, id: string) {
  const [row] = await w.tx
    .select()
    .from(node)
    .where(and(eq(node.id, id), eq(node.organizationId, w.organizationId)))
    .for("update");
  if (!row) throw notFound("machine");
  return row;
}
/** draining finishes what runs. quarantined and removed stop it now; its jobs move to another node. */
export const setNode = (
  hub: Hub,
  principal: Principal,
  id: string,
  step: "drain" | "resume" | "quarantine" | "remove",
) =>
  manage(
    hub,
    principal,
    async (w, by) => {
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
      if (principal.kind === "service" && row.state === "quarantined")
        requireCan(principal, "manageFleet");
      requireStep(nodeMachine, row.state, step);
      await w.tx
        .update(node)
        .set({ state: nodeMachine.steps[step].to[0]! })
        .where(own(node, w.organizationId, id));
      if (step === "remove")
        await w.tx
          .delete(machineSignIn)
          .where(
            and(eq(machineSignIn.organizationId, w.organizationId), eq(machineSignIn.nodeId, id)),
          );
      // An expired lease is what the recovery sweep looks for.
      if (stops)
        await w.tx
          .update(attempt)
          .set({ leaseExpiresAt: sql`now() - interval '1 second'` })
          .where(
            and(
              eq(attempt.organizationId, w.organizationId),
              eq(attempt.nodeId, id),
              inArray(attempt.state, [...liveAttemptStates]),
            ),
          );
      await w.audit(
        by,
        `machine.${step}`,
        { kind: "machine", id, name: row.name },
        { running: running.length },
      );
      await w.notify("node", id);
      if (step === "resume") await w.notify("work", id);
      if (stops) await w.notify("sweep", id);
    },
    step === "resume" || step === "drain",
  );
/** Lets a machine hold the code its admitter may read. Never less than it may already. */
export const admitNode = (hub: Hub, principal: Principal, id: string) =>
  manage(hub, principal, async (w, by, now) => {
    const row = await lockNode(w, id);
    const reach = now.kind === "person" ? nodeReachOf(now.role) : "organization";
    if (nodeReaches.indexOf(reach) <= nodeReaches.indexOf(row.reach))
      throw new ShiftError(
        "forbidden",
        "Only an owner can let this machine into private projects.",
      );
    await w.tx
      .update(node)
      .set({ reach })
      .where(own(node, w.organizationId, id));
    await w.audit(
      by,
      "machine.admit",
      { kind: "machine", id, name: row.name },
      { from: row.reach, reach },
    );
    await w.notify("node", id);
    await w.notify("work", id);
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
    await w.tx
      .update(node)
      .set(input)
      .where(own(node, w.organizationId, id));
    await w.audit(
      by,
      "machine.update",
      { kind: "machine", id, name: input.name },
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
  const running = sql<number>`(select count(*)::int from attempt a where a.machine_id = "machine"."id" and a.state in ('assigned','running','waiting'))`;
  const nodes = await hub.db
    .select({
      id: node.id,
      name: node.name,
      poolId: node.poolId,
      state: node.state,
      reach: node.reach,
      machine: node.machine,
      agents: node.agents,
      lastSeenAt: node.lastSeenAt,
      refusing: node.refusing,
      lastError: node.lastError,
      createdAt: node.createdAt,
      running,
      online: sql<boolean>`${node.lastSeenAt} > now() - ${sql.raw(`interval '${ONLINE_SECONDS} seconds'`)}`,
    })
    .from(node)
    .where(and(eq(node.organizationId, principal.organizationId), ne(node.state, "removed")))
    .orderBy(asc(node.name));
  const versions = await readVersions(hub, principal, nodes);
  return {
    registry: versions.registry,
    agents: versions.agents,
    trialMachine: nodes.length ? null : await trialMachine(hub, principal.organizationId),
    /** The version this hub gives to nodes. Null: it was started without one. */
    release: bundleIn(hub.config.SHIFT_NODE_BUNDLE)?.version ?? null,
    pools: pools.map(({ id, name, isDefault, projectIds }) => ({
      id,
      name,
      isDefault,
      projectIds,
    })),
    machines: nodes.map((row) => {
      const { agents: _, ...n } = row;
      const { harnesses, agents: __, ...machine } = n.machine;
      return {
        ...n,
        machine: { ...machine, codingTools: harnesses.map(({ id, version }) => ({ id, version })) },
        agents: versions.of(row),
        steps: nodeMachine.available(n.state),
      };
    }),
  };
}

const everything = <T>(hub: Hub, principal: Principal, run: (w: Write, by: Actor) => Promise<T>) =>
  write(hub, principal.organizationId, async (w) => {
    const now = await refresh(w.tx, principal);
    requireCan(now, "manageOrganization");
    return run(w, actor(now));
  });
/** Unfinished jobs of the organization, in the order everyone locks them. */
const jobsWhere = (w: Write, where: SQL | undefined) =>
  w.tx
    .select({ id: job.id })
    .from(job)
    .where(and(eq(job.organizationId, w.organizationId), where))
    .orderBy(asc(job.projectId), asc(job.id));

/**
 * Stops everything the organization runs, now. Nothing is lost: jobs are held with what they saved,
 * and `resumeEverything` undoes exactly this.
 */
export const emergencyStop = (hub: Hub, principal: Principal) =>
  everything(hub, principal, async (w, by) => {
    const paused = await w.tx
      .update(project)
      .set({ pausedAt: sql`now()`, stopped: true })
      .where(
        and(
          eq(project.organizationId, w.organizationId),
          isNull(project.pausedAt),
          isNull(project.archivedAt),
        ),
      )
      .returning({ id: project.id });
    const text = `Stopped with everything else by ${by.name}.`;
    let stopped = 0;
    for (const { id } of await jobsWhere(
      w,
      inArray(job.state, [...jobMachine.steps.requeue.from]),
    )) {
      const row = await lockJob(w.tx, w.organizationId, id);
      if (!jobMachine.allows(row.state, "requeue")) continue;
      // A question stays open, and its job waits for the answer without a machine.
      const waits = jobMachine.allows(row.state, "proceed");
      if (waits && row.parkedAt) continue;
      await stopAttempt(w, row, by, waits);
      if (waits) await saveJob(w, row, { parkedAt: new Date() });
      else
        await moveJob(
          w,
          row,
          "requeue",
          "held",
          { stopped: true, wait: { on: "held", text }, nextReason: "recovery" },
          by,
        );
      stopped++;
    }
    await w.audit(
      by,
      "organization.stop",
      { kind: "organization", id: w.organizationId },
      { projects: paused.length, jobs: stopped },
    );
    logLine("warn", "Everything stopped", { organizationId: w.organizationId, jobs: stopped });
    for (const { id } of paused) await w.notify("project", id, id);
    return { projects: paused.length, jobs: stopped };
  });

/** Undoes the emergency stop: what it paused and held goes on, and what people had paused before stays so. */
export const resumeEverything = (hub: Hub, principal: Principal) =>
  everything(hub, principal, async (w, by) => {
    const projects = await w.tx
      .update(project)
      .set({ pausedAt: null, stopped: false })
      .where(and(eq(project.organizationId, w.organizationId), project.stopped))
      .returning({ id: project.id });
    let resumed = 0;
    for (const { id } of await jobsWhere(w, sql`${job.stopped}`)) {
      const row = await lockJob(w.tx, w.organizationId, id);
      if (!row.stopped || !jobMachine.allows(row.state, "resume")) continue;
      await moveJob(w, row, "resume", "queued", { notBefore: null }, by);
      resumed++;
    }
    await w.audit(
      by,
      "organization.resume",
      { kind: "organization", id: w.organizationId },
      { projects: projects.length, jobs: resumed },
    );
    logLine("info", "Everything resumed", { organizationId: w.organizationId, jobs: resumed });
    for (const { id } of projects) await w.notify("project", id, id);
    await w.notify("work", w.organizationId);
    return { projects: projects.length, jobs: resumed };
  });

/** What `Resume everything` would bring back. Null: nothing is stopped. */
export async function readStop(hub: Hub, principal: Principal) {
  const [[projects], [jobs]] = await Promise.all([
    hub.db
      .select({ n: sql<number>`count(*)::int`, since: sql<Date | null>`min(${project.pausedAt})` })
      .from(project)
      .where(and(eq(project.organizationId, principal.organizationId), project.stopped)),
    hub.db
      .select({ n: sql<number>`count(*)::int` })
      .from(job)
      .where(and(eq(job.organizationId, principal.organizationId), job.stopped)),
  ]);
  return projects!.n + jobs!.n > 0
    ? {
        projects: projects!.n,
        jobs: jobs!.n,
        since: projects!.since && new Date(projects!.since).toISOString(),
      }
    : null;
}
