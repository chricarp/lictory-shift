import {
  applyFloor,
  harnesses,
  nodeMachine,
  nodeReaches,
  ONLINE_SECONDS,
} from "@lictory/shift-contracts";
import type { Wait } from "@lictory/shift-contracts/causes";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Executor } from "../db/client.ts";
import { job, node, pool, type modelConnection, type profile, type project } from "../db/schema.ts";
import { openBreakers } from "./breaker.ts";
import { budgetCheck } from "./budgets.ts";
import type { JobRow } from "./jobs.ts";
import { credentialProblem } from "./model-access.ts";
import { organizationRules, type Rules } from "./settings.ts";

type Target = typeof project.$inferSelect;
type Choice = {
  profile: typeof profile.$inferSelect;
  connection: typeof modelConnection.$inferSelect | null;
};
type Requester = Parameters<typeof credentialProblem>[2] & { nextReason?: JobRow["nextReason"] };
type Placement = {
  pool: typeof pool.$inferSelect;
  node: typeof node.$inferSelect | null;
  running: number;
};
export type Eligibility = { problem: string | null; wait: Wait | null };

// Parked jobs still need a person but no longer take a slot.
export const executing = sql`${job.state} in ('assigned','running','waiting') and exists (select 1 from attempt a where a.organization_id=${job.organizationId} and a.job_id=${job.id} and a.state in ('assigned','running','waiting'))`;

export async function availability(tx: Executor, org: string, projects: string[]) {
  const [machines, running, budget, down, { floor }] = await Promise.all([
    tx
      .select({
        pool,
        node,
        running: sql<number>`(select count(*)::int from attempt a where a.organization_id=${org} and a.node_id=${node.id} and a.state in ('assigned','running','waiting'))`,
      })
      .from(pool)
      .leftJoin(node, and(eq(node.poolId, pool.id), eq(node.organizationId, org)))
      .where(eq(pool.organizationId, org)),
    projects.length
      ? tx
          .select({ id: job.projectId, n: sql<number>`count(*)::int` })
          .from(job)
          .where(and(eq(job.organizationId, org), inArray(job.projectId, projects), executing))
          .groupBy(job.projectId)
      : [],
    budgetCheck(tx, org, projects),
    openBreakers(tx, org),
    organizationRules(tx, org),
  ]);
  const counts = new Map(running.map((r) => [r.id, r.n]));
  return (p: Target | null, chosen: Choice, by: Requester) =>
    eligibility(p, chosen, by, {
      machines,
      down,
      running: counts.get(p?.id ?? "") ?? 0,
      budget,
      floor,
    });
}

export function eligibility(
  p: Target | null,
  chosen: Choice,
  by: Requester,
  {
    machines,
    running,
    budget,
    down,
    floor,
  }: {
    floor: Rules["floor"];
    down?: Awaited<ReturnType<typeof openBreakers>>;
    machines: Placement[];
    running: number;
    budget: Awaited<ReturnType<typeof budgetCheck>>;
  },
): Eligibility {
  const cannot = (problem: string) => ({ problem, wait: null });
  const waits = (on: Wait["on"], text: string, until?: string) => ({
    problem: null,
    wait: { on, text, ...(until && { until }) },
  });
  const { profile: f, connection } = chosen;
  // What only has to be published needs no model.
  const free = by.nextReason === "publish";
  const invalid = free
    ? null
    : credentialProblem(f, connection, by, p && applyFloor(p.policy, floor));
  if (invalid) return cannot(invalid);
  if (p?.archivedAt) return cannot("Ask a maintainer to restore this project.");
  const pools = machines.filter((m) => (f.poolId ? m.pool.id === f.poolId : m.pool.isDefault));
  if (
    !pools.length ||
    (p && pools.every((m) => m.pool.projectIds && !m.pool.projectIds.includes(p.id)))
  )
    return cannot("Ask an administrator to allow this project in the agent’s pool.");
  const limit = free ? null : budget(p?.id ?? null, chosen);
  if (limit)
    return limit.until
      ? waits("budget", limit.text, limit.until)
      : cannot(limit.text + " Ask an administrator to set the price.");
  const outage = down?.(free ? null : f.connectionId, p);
  if (outage) return { problem: null, wait: outage };
  if (p?.pausedAt)
    return waits(
      "paused",
      `${p.name} is ${p.stopped ? "stopped" : "paused"}. A maintainer needs to resume it.`,
    );
  if (p && running >= p.policy.maxConcurrentJobs)
    return waits(
      "project_limit",
      `The project runs ${running} of ${p.policy.maxConcurrentJobs} jobs. A maintainer can raise the limit.`,
    );
  const installed = pools.filter(
    ({ node: n }) =>
      n &&
      n.state !== "removed" &&
      (f.harness === "acp" || n.machine.harnesses.some((h) => h.id === f.harness)),
  );
  const label = harnesses[f.harness].label;
  if (!installed.length)
    return waits("machine", `Ask an administrator to add a machine with ${label} to this pool.`);
  // A machine holds only code that whoever let it in may read.
  const needed = nodeReaches.indexOf(p?.visibility ?? "organization");
  const admitted = installed.filter(({ node: n }) => nodeReaches.indexOf(n!.reach) >= needed);
  if (!admitted.length)
    return waits(
      "machine",
      p?.visibility === "private"
        ? `Ask an owner to let a machine with ${label} into private projects under Machines.`
        : `Ask an administrator to let a machine with ${label} in under Machines.`,
    );
  const online = admitted.filter(
    ({ node: n }) =>
      n &&
      nodeMachine.allows(n.state, "drain") &&
      Date.now() - n.lastSeenAt.getTime() < ONLINE_SECONDS * 1000,
  );
  if (!online.length) return waits("machine", `Waiting for an online machine with ${label}.`);
  const accepting = online.filter((m) => !m.node!.refusing);
  if (!accepting.length)
    return waits(
      "machine",
      "Machines in this pool are refusing work. Ask an operator to check Machines.",
    );
  if (accepting.every((m) => m.running >= m.node!.machine.slots))
    return waits("slot", "Every available machine is busy.");
  return { problem: null, wait: null };
}
