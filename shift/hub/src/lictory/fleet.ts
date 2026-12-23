import {
  codingTools,
  liveAttemptStates,
  nodeMachine,
  ONLINE_SECONDS,
  projectPolicy,
} from "@lictory/shift-contracts";
import { and, asc, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { Executor } from "../db/client.ts";
import { attempt, modelConnection, node, pool, agent, project } from "../db/schema.ts";
import type { ProjectRow } from "../domain/access.ts";
import type { Hub } from "../domain/core.ts";
import { availability, type Eligibility } from "../domain/eligibility.ts";
import { credentialProblem } from "../domain/model-access.ts";
import { bundleIn } from "../domain/releases.ts";
import { organizationRules } from "../domain/settings.ts";
import { nowhere } from "./git.ts";
import type { WorkWait } from "./protocol.ts";
import { address, allows } from "./repositories.ts";

/** The prefix keeps Lictory from comparing it with the versions of its own runners. */
export const version = (config: Hub["config"]) =>
  `shift/${bundleIn(config.SHIFT_NODE_BUNDLE)?.version ?? "0.0.0"}`.slice(0, 40);

/** What Lictory asks for has no requester here. It asks its own people. */
const by = {
  sourceKind: "lictory" as const,
  requestedBy: null,
  runBy: null,
  requestedByToken: null,
};
/** What the rules see of a project that is still to be made. */
const unborn = {
  id: "",
  visibility: "private",
  policy: projectPolicy.parse({}),
  pausedAt: null,
  archivedAt: null,
} as ProjectRow;

export const later = (text: string, until: string | null = null): WorkWait => ({
  text: text.slice(0, 400),
  until,
});
const waitOf = ({ problem, wait }: Eligibility): WorkWait | null =>
  problem ? later(problem) : wait && later(wait.text, wait.until ?? null);

type Of = { id: string; repositories: readonly string[] };

/** What this fleet runs for Lictory, by the rules the queue itself goes by. */
export async function fleet({ config }: Pick<Hub, "config">, tx: Executor, org: string) {
  const [projects, chosen, machines, busy, { floor }] = await Promise.all([
    tx
      .select()
      .from(project)
      .where(
        and(
          eq(project.organizationId, org),
          or(isNull(project.archivedAt), isNotNull(project.lictoryConnectionId)),
        ),
      ),
    tx
      .select({ agent, connection: modelConnection })
      .from(agent)
      .leftJoin(
        modelConnection,
        and(eq(agent.connectionId, modelConnection.id), eq(modelConnection.organizationId, org)),
      )
      .where(and(eq(agent.organizationId, org), isNull(agent.archivedAt)))
      .orderBy(asc(sql`lower(${agent.name})`), asc(agent.id)),
    tx
      .select({ node, pool })
      .from(node)
      .innerJoin(pool, and(eq(node.poolId, pool.id), eq(pool.organizationId, org)))
      .where(
        and(
          eq(node.organizationId, org),
          gt(node.lastSeenAt, sql`now()-make_interval(secs => ${ONLINE_SECONDS})`),
        ),
      ),
    tx
      .select({ nodeId: attempt.nodeId })
      .from(attempt)
      .where(and(eq(attempt.organizationId, org), inArray(attempt.state, [...liveAttemptStates]))),
    organizationRules(tx, org),
  ]);
  // Someone's own subscription is theirs, and never does work Lictory hands out.
  const shared = chosen
    .filter((c) => !credentialProblem(c.agent, c.connection, by, null))
    .slice(0, 100);
  const check = await availability(
    tx,
    org,
    projects.map((p) => p.id),
  );
  const accepting = machines
    .map((m) => m.node)
    .filter((n) => nodeMachine.allows(n.state, "drain") && !n.refusing);
  const slots = accepting.reduce((n, m) => n + m.machine.slots, 0);
  const freeSlots = Math.max(
    0,
    slots - busy.filter((a) => accepting.some((n) => n.id === a.nodeId)).length,
  );
  type Choice = (typeof shared)[number];
  /** What keeps an agent from starting in a project, or in one its first session will make. */
  const why = (p: ProjectRow | null, c: Choice) => waitOf(check(p ?? unborn, c, by));

  /** The project that does the work in a repository, null for one still to be made, or why it does not start. */
  function place(link: Of, key: string | null): { project: ProjectRow | null } | WorkWait {
    if (key && !allows(link, key))
      return later(`Shift takes no work in ${key}. Add it in Shift's Lictory settings.`);
    const there = projects.filter((p) =>
      key
        ? address(p.cloneUrl)?.toLowerCase() === key.toLowerCase()
        : p.cloneUrl === nowhere({ config }),
    );
    const mine = there.find((p) => p.lictoryConnectionId === link.id);
    if (mine) return { project: mine };
    if (key && there.some((p) => !p.lictoryConnectionId))
      return later(`Shift has its own project for ${key}. Hand it over in Shift's settings.`);
    if (projects.some((p) => p.stopped))
      return later("New work waits until every project stopped in Shift is resumed there.");
    return { project: null };
  }
  return {
    projects,
    check,
    place,
    report(held: number) {
      return {
        os: process.platform,
        arch: process.arch,
        version: version(config),
        isolation: accepting.every((n) => n.machine.isolation === "container")
          ? ("container" as const)
          : ("host" as const),
        maxSessions: Math.max(1, Math.min(64, held + freeSlots)),
        // Lictory picks one of the agents below, never a coding tool.
        harnesses: [],
      };
    },
    /**
     * What it takes, and what keeps each agent from starting now: anywhere, or in one repository.
     * It fits in so many bytes. The agents and the repositories come first, then the reasons. A
     * session given in spite of one Lictory has not heard goes back to it with the reason.
     */
    offers(link: Of, bytes = Infinity) {
      const fits = (it: unknown) => (bytes -= Buffer.byteLength(JSON.stringify(it)) + 1) >= 0;
      const agents = shared.map((c) => ({ c, wait: waitOf(check(null, c, by)) }));
      const free = agents.filter((a) => !a.wait).map((a) => a.c);
      const named = new Set(link.repositories);
      // Those a rule for all of an owner's let in have a project, and with it reasons of their own.
      const others = projects.flatMap((p) => {
        const key = p.lictoryConnectionId === link.id && address(p.cloneUrl)?.toLowerCase();
        return key && !named.has(key) && allows(link, key) && p.cloneUrl !== nowhere({ config })
          ? [key]
          : [];
      });
      const whole = {
        url: config.SHIFT_URL,
        rules: {
          approval: floor.mergeBy !== "shift",
          fourEyes: floor.mergeBy === "second",
          checks: floor.requiredChecks.length > 0,
          protectedPaths: floor.protectedPaths.length > 0,
          requiredChecks: floor.requiredChecks,
        },
        agents: agents.map(({ c }) => ({
          id: c.agent.id,
          name: c.agent.name.slice(0, 80),
          harness: codingTools[c.agent.codingTool].label,
          model: c.agent.model,
          minutes: c.agent.maxMinutes,
          wait: null as WorkWait | null,
        })),
        repositories: [] as { url: string | null; waits: Record<string, WorkWait> }[],
      };
      fits(whole);
      whole.repositories = [null, ...named, ...others]
        .slice(0, 500)
        .map((url) => ({ url, waits: {} }))
        .filter(fits);
      agents.forEach(({ wait }, i) => {
        if (wait && fits(wait)) whole.agents[i]!.wait = wait;
      });
      for (const { url, waits } of whole.repositories) {
        if (bytes <= 0) break;
        const found = place(link, url);
        for (const c of free) {
          const wait = "project" in found ? why(found.project, c) : found;
          if (wait && fits([c.agent.id, wait])) waits[c.agent.id] = wait;
        }
      }
      return whole;
    },
    /** The agent Lictory asks for, never another, and why it cannot start in this project now. */
    choose(p: ProjectRow | null, id: string) {
      const c = shared.find((one) => one.agent.id === id);
      return c
        ? { agent: c.agent, wait: why(p, c) }
        : { agent: null, wait: later("Shift no longer offers this agent. Choose another.") };
    },
  };
}
