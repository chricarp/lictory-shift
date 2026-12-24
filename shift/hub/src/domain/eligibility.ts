import {
  applyFloor,
  codingTools,
  nodeMachine,
  nodeReaches,
  ONLINE_SECONDS,
} from "@lictory/shift-contracts";
import type { Wait } from "@lictory/shift-contracts/causes";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { Executor } from "../db/client.ts";
import { job, node, pool, modelConnection, agent, project } from "../db/schema.ts";
import { own } from "./core.ts";
import { agentModesOf } from "./agent-versions.ts";
import { openBreakers } from "./breaker.ts";
import { budgetCheck } from "./budgets.ts";
import type { JobRow } from "./jobs.ts";
import { credentialProblem } from "./model-access.ts";
import { signInAt, signInsOf, signInWait, usable, type SignIns } from "./machine-sign-ins.ts";
import { organizationRules, type Rules } from "./settings.ts";

type Target = typeof project.$inferSelect;
type Choice = {
  agent: typeof agent.$inferSelect;
  connection: typeof modelConnection.$inferSelect | null;
};
type Requester = Parameters<typeof credentialProblem>[2] & { nextReason?: JobRow["nextReason"] };
type Placement = {
  pool: typeof pool.$inferSelect;
  node: typeof node.$inferSelect | null;
  running: number;
};
export type Eligibility = { problem: string | null; wait: Wait | null; missingTool?: boolean };

// Parked jobs still need a person but no longer take a slot.
export const executing = sql`${job.state} in ('assigned','running','waiting') and exists (select 1 from attempt a where a.organization_id=${job.organizationId} and a.job_id=${job.id} and a.state in ('assigned','running','waiting'))`;

/**
 * What is due in the queue. Jobs that wait for the same count as one row, with the job that waits longest:
 * a long queue is read at every scan and by every machine whose job waits for a person.
 */
export function queued(tx: Executor, org: string, where: SQL | undefined) {
  const due = sql`greatest(${job.stateSince}, ${job.notBefore})`;
  const alike = tx
    .select({
      id: sql<string>`(array_agg(${job.id} order by ${due}))[1]`.as("oldest"),
      jobs: sql<number>`count(*)::int`.as("jobs"),
      overdue: sql<number>`(count(*) filter (where ${due} < now() - interval '1 hour'))::int`.as(
        "overdue",
      ),
    })
    .from(job)
    .innerJoin(project, own(project, org, job.projectId))
    .innerJoin(agent, own(agent, org, job.agentId))
    .where(
      and(
        eq(job.organizationId, org),
        eq(job.state, "queued"),
        sql`coalesce(${job.notBefore},now()) <= now()`,
        where,
      ),
    )
    .groupBy(
      job.projectId,
      job.agentId,
      job.sourceKind,
      job.requestedBy,
      job.requestedByToken,
      job.runBy,
      sql`${job.nextReason} = 'publish'`,
    )
    .as("alike");
  return tx
    .select({
      id: job.id,
      number: job.number,
      jobs: alike.jobs,
      overdue: alike.overdue,
      project,
      agent,
      connection: modelConnection,
      sourceKind: job.sourceKind,
      requestedBy: job.requestedBy,
      requestedByToken: job.requestedByToken,
      runBy: job.runBy,
      nextReason: job.nextReason,
    })
    .from(alike)
    .innerJoin(job, and(eq(job.organizationId, org), eq(job.id, alike.id)))
    .innerJoin(project, own(project, org, job.projectId))
    .innerJoin(agent, own(agent, org, job.agentId))
    .leftJoin(modelConnection, own(modelConnection, org, agent.connectionId))
    .orderBy(job.stateSince);
}

export async function availability(tx: Executor, org: string, projects: string[]) {
  const [machines, running, budget, down, { floor }, signIns, modes] = await Promise.all([
    tx
      .select({
        pool,
        node,
        running: sql<number>`(select count(*)::int from attempt a where a.organization_id=${org} and a.machine_id=${node.id} and a.state in ('assigned','running','waiting'))`,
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
    signInsOf(tx, org),
    agentModesOf(tx, org),
  ]);
  const counts = new Map(running.map((r) => [r.id, r.n]));
  return (
    p: Target | null,
    chosen: Choice,
    by: Requester,
    release?: { nodeId: string; projectId: string; plans: string[] },
  ) =>
    eligibility(p, chosen, by, {
      machines: release
        ? machines.map((m) =>
            m.node?.id === release.nodeId ? { ...m, running: m.running - 1 } : m,
          )
        : machines,
      down,
      running: (counts.get(p?.id ?? "") ?? 0) - Number(!!release && release.projectId === p?.id),
      budget,
      modes,
      floor,
      signIns: release
        ? signIns.map((s) =>
            s.nodeId === release.nodeId && release.plans.includes(s.connectionId)
              ? { ...s, busy: false }
              : s,
          )
        : signIns,
    });
}

const isOnline = ({ node: n }: Placement) =>
  !!n &&
  nodeMachine.allows(n.state, "drain") &&
  Date.now() - n.lastSeenAt.getTime() < ONLINE_SECONDS * 1000;
const refusing =
  "Machines for this project are refusing work. Ask an administrator to check Machines.";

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
    signIns,
    modes,
  }: {
    modes?: Awaited<ReturnType<typeof agentModesOf>>;
    signIns: SignIns;
    floor: Rules["floor"];
    down?: Awaited<ReturnType<typeof openBreakers>>;
    machines: Placement[];
    running: number;
    budget: Awaited<ReturnType<typeof budgetCheck>>;
  },
): Eligibility {
  const cannot = (problem: string) => ({ problem, wait: null });
  const waits = (on: Wait["on"], text: string, more: Partial<Wait> = {}) => ({
    problem: null,
    wait: { on, text, ...more },
  });
  const { agent: f, connection } = chosen;
  // What only has to be published needs no model.
  const free = by.nextReason === "publish";
  const invalid = free
    ? null
    : credentialProblem(f, connection, by, p && applyFloor(p.policy, floor));
  if (invalid) return cannot(invalid);
  if (p?.archivedAt) return cannot("Ask a maintainer to restore this project.");
  const limit = free ? null : budget(p?.id ?? null, chosen);
  if (limit)
    return limit.until
      ? waits("budget", limit.text, { until: limit.until })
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
  const pools = machines.filter(
    (m) => !p || !m.pool.projectIds || m.pool.projectIds.includes(p.id),
  );
  if (!pools.length)
    return waits(
      "machine",
      "No machine allows this project. Ask an administrator to allow it under Machines.",
    );
  const installed = pools.filter(
    ({ node: n }) =>
      n && n.state !== "removed" && n.machine.harnesses.some((h) => h.id === f.codingTool),
  );
  const label = codingTools[f.codingTool].label;
  if (!installed.length) {
    const policy = modes?.get(f.codingTool);
    if (policy?.mode === "off")
      return waits(
        "machine",
        `${label} is turned off. An administrator turns it on under Machines.`,
      );
    // Machines that install agents by themselves will have it, or say why not.
    const installing = pools.filter(({ node: n }) => n?.state === "active" && n.machine.agents);
    if (installing.length) {
      const there = installing.filter(isOnline);
      if (!there.length) return waits("machine", "Waiting for a machine to come online.");
      const working = there.filter(({ node: n }) => !n!.refusing);
      if (!working.length) return waits("machine", refusing);
      const look = "An administrator looks under Machines, Agents.";
      const coming = working.map(({ node: n }) => {
        const { use, next } = n!.agents[f.codingTool] ?? {};
        const version = next ?? use;
        const copy = n!.machine.agents!.find((c) => c.id === f.codingTool && c.version === version);
        return version ? (copy?.state ?? "installing") : null;
      });
      if (coming.some((state) => state && state !== "failed"))
        return waits("slot", `Installing ${label}.`);
      if (coming.includes("failed"))
        return waits("machine", `No machine can install ${label}. ${look}`);
      if (policy?.problem) return waits("machine", `The hub cannot look up ${label}. ${look}`);
      if (policy?.stopped) return waits("machine", `No version of ${label} works here. ${look}`);
      return waits("slot", `Installing ${label}.`);
    }
    return {
      missingTool: true,
      ...waits(
        "machine",
        `${p ? "This project" : "It"} needs a machine with ${label}. An administrator adds one under Machines.`,
      ),
    };
  }
  // A machine holds only code that whoever let it in may read.
  const needed = nodeReaches.indexOf(p?.visibility ?? "organization");
  const admitted = installed.filter(({ node: n }) => nodeReaches.indexOf(n!.reach) >= needed);
  if (!admitted.length)
    return waits(
      "machine",
      `Ask an owner to let a machine with ${label} into private projects under Machines.`,
    );
  const plan = !free && connection?.provider === "plan" ? connection : null;
  const signIn = (m: Placement) => plan && signInAt(signIns, plan, m.node?.id);
  const signedIn = plan ? admitted.filter((m) => usable(signIn(m)!)) : admitted;
  if (!signedIn.length)
    return {
      problem: null,
      wait: signInWait(
        signIns,
        plan!,
        admitted.map((m) => m.node!.id),
      ),
    };
  const online = signedIn.filter(isOnline);
  if (!online.length)
    return waits(
      "machine",
      plan
        ? `Waiting for a machine that is signed in to ${plan.name} to come online.`
        : `Waiting for an online machine with ${label}.`,
    );
  const accepting = online.filter((m) => !m.node!.refusing && !m.node!.machine.updating);
  if (!accepting.length && online.some((m) => m.node!.machine.updating))
    return waits("slot", "Waiting for a machine to finish updating.");
  if (!accepting.length) return waits("machine", refusing);
  const room = accepting.filter((m) => m.running < m.node!.machine.slots);
  if (!room.length) return waits("slot", "Every available machine is busy.");
  if (plan && room.every((m) => signIn(m)!.busy))
    return waits(
      "slot",
      `Another job uses ${plan.name}. A sign-in serves one job at a time on each machine.`,
      { connectionId: plan.id },
    );
  return { problem: null, wait: null };
}
