import {
  liveAttemptStates,
  nodeMachine,
  ONLINE_SECONDS,
  type Harness,
} from "@lictory/shift-contracts";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import type { Executor } from "../db/client.ts";
import { attempt, job, modelConnection, node, pool, profile } from "../db/schema.ts";
import type { Hub } from "../domain/core.ts";
import { credentialProblem } from "../domain/model-access.ts";
import { bundleIn } from "../domain/releases.ts";

const wireId = (id: Harness) => (id === "claude" ? "claude-code" : id);
export const shiftId = (id: string) => (id === "claude-code" ? "claude" : id);
export const legacyHarnesses = ["claude-code", "codex", "opencode"];
/** The prefix keeps Lictory from comparing it with the versions of its own runners. */
export const version = (config: Hub["config"]) =>
  `shift/${bundleIn(config.SHIFT_NODE_BUNDLE)?.version ?? "0.0.0"}`.slice(0, 40);

export async function fleet(
  { config }: Pick<Hub, "config">,
  tx: Executor,
  org: string,
  accepted = legacyHarnesses,
) {
  const machines = await tx
    .select({ node, pool })
    .from(node)
    .innerJoin(pool, and(eq(node.poolId, pool.id), eq(pool.organizationId, org)))
    .where(
      and(
        eq(node.organizationId, org),
        gt(node.lastSeenAt, sql`now()-make_interval(secs => ${ONLINE_SECONDS})`),
      ),
    );
  const profiles = await tx
    .select({ profile, connection: modelConnection })
    .from(profile)
    .leftJoin(
      modelConnection,
      and(eq(profile.connectionId, modelConnection.id), eq(modelConnection.organizationId, org)),
    )
    .where(eq(profile.organizationId, org));
  const usable = profiles
    .filter(
      ({ profile: p, connection: c }) =>
        (!p.connectionId || c) &&
        accepted.includes(wireId(p.harness)) &&
        !credentialProblem(
          p,
          c,
          {
            sourceKind: "lictory",
            requestedBy: null,
            requestedByToken: null,
          },
          null,
        ),
    )
    .map(({ profile: p }) => p);
  const busy = await tx
    .select({ nodeId: attempt.nodeId })
    .from(attempt)
    .where(and(eq(attempt.organizationId, org), inArray(attempt.state, [...liveAttemptStates])));
  const queued = await tx
    .select({ profileId: job.profileId, projectId: job.projectId })
    .from(job)
    .where(and(eq(job.organizationId, org), eq(job.state, "queued")));
  const available = machines
    .filter((m) => nodeMachine.allows(m.node.state, "drain"))
    .map(({ node: n, pool: p }) => {
      const candidates = usable.filter(
        (u) =>
          (u.poolId ? u.poolId === p.id : p.isDefault) &&
          n.machine.harnesses.some((h) => h.id === u.harness),
      );
      return {
        machine: n.machine,
        candidates,
        projects: p.projectIds,
        free: n.machine.slots - busy.filter((a) => a.nodeId === n.id).length,
      };
    });
  // Count a queued reservation once, even when several nodes could take it.
  for (const q of queued) {
    const slot = available.find(
      (s) =>
        s.free > 0 &&
        (!s.projects || s.projects.includes(q.projectId)) &&
        s.candidates.some((p) => p.id === q.profileId),
    );
    if (slot) slot.free--;
  }
  const harnesses = new Map<string, string | null>();
  let freeSlots = 0;
  for (const slot of available) {
    if (slot.free <= 0 || !slot.candidates.length || slot.projects?.length === 0) continue;
    freeSlots += slot.free;
    for (const p of slot.candidates) {
      const id = wireId(p.harness);
      const v = slot.machine.harnesses.find((h) => h.id === p.harness)!.version;
      harnesses.set(id, harnesses.has(id) && harnesses.get(id) !== v ? null : v);
    }
  }
  return {
    freeSlots: Math.min(64, freeSlots),
    report(held: number) {
      return {
        os: process.platform,
        arch: process.arch,
        version: version(config),
        isolation:
          available.length && available.every((s) => s.machine.isolation === "container")
            ? "container"
            : "host",
        maxSessions: Math.max(1, Math.min(64, held + freeSlots)),
        harnesses: Array.from(harnesses, ([id, version]) => ({ id, version })),
      };
    },
    choose(projectId: string, preferred: string | null, harness: string, model: string | null) {
      const fits = usable.filter(
        (p) =>
          wireId(p.harness) === harness &&
          (!model || model === p.model) &&
          available.some(
            (s) =>
              s.free > 0 &&
              s.candidates.includes(p) &&
              (!s.projects || s.projects.includes(projectId)),
          ),
      );
      return fits.find((p) => p.id === preferred) ?? (fits.length === 1 ? fits[0] : undefined);
    },
  };
}
