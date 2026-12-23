import {
  liveAttemptStates,
  nodeMachine,
  ONLINE_SECONDS,
  type Harness,
} from "@lictory/shift-contracts";
import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { Executor } from "../db/client.ts";
import { attempt, modelConnection, node, pool, profile, project } from "../db/schema.ts";
import type { ProjectRow } from "../domain/access.ts";
import type { Hub } from "../domain/core.ts";
import { availability, type Eligibility } from "../domain/eligibility.ts";
import { credentialProblem } from "../domain/model-access.ts";
import { bundleIn } from "../domain/releases.ts";
import type { Config } from "./connections.ts";
import type { WorkWait } from "./protocol.ts";
import { nowhere } from "./git.ts";

const wireId = (id: Harness) => (id === "claude" ? "claude-code" : id);
export const shiftId = (id: string) => (id === "claude-code" ? "claude" : id);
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
/** An agent without a model takes its harness's own. */
const DEFAULT_MODEL = "default";
export const waitOf = ({ problem, wait }: Eligibility): WorkWait | null => {
  const text = problem ?? wait?.text;
  return text ? { text: text.slice(0, 400), until: (!problem && wait?.until) || null } : null;
};

/** What this fleet runs for Lictory, by the rules the queue itself goes by. */
export async function fleet({ config }: Pick<Hub, "config">, tx: Executor, org: string) {
  const [projects, chosen, machines, busy] = await Promise.all([
    tx
      .select()
      .from(project)
      .where(and(eq(project.organizationId, org), isNull(project.archivedAt))),
    tx
      .select({ profile, connection: modelConnection })
      .from(profile)
      .leftJoin(
        modelConnection,
        and(eq(profile.connectionId, modelConnection.id), eq(modelConnection.organizationId, org)),
      )
      .where(and(eq(profile.organizationId, org), isNull(profile.archivedAt)))
      .orderBy(asc(sql`lower(${profile.name})`), asc(profile.id)),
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
  ]);
  // Someone's own subscription is theirs, and never does work Lictory hands out.
  const shared = chosen.filter((c) => !credentialProblem(c.profile, c.connection, by, null));
  const check = await availability(
    tx,
    org,
    projects.map((p) => p.id),
  );
  const accepting = machines
    .map((m) => m.node)
    .filter((n) => nodeMachine.allows(n.state, "drain") && !n.refusing && n.reach !== "none");
  const slots = accepting.reduce((n, m) => n + m.machine.slots, 0);
  const freeSlots = Math.max(
    0,
    slots - busy.filter((a) => accepting.some((n) => n.id === a.nodeId)).length,
  );
  const stopped = projects.some((p) => p.stopped)
    ? { text: "Everything is stopped in Shift.", until: null }
    : null;
  const why = (p: ProjectRow | null, c: (typeof shared)[number]) => waitOf(check(p, c, by));
  /** One agent that can start here is enough. Without any, the first says why. */
  const anyone = (p: ProjectRow) => {
    const waits = shared.map((c) => why(p, c));
    return waits.length && waits.every((w) => w) ? waits[0]! : null;
  };
  const harnesses = [...new Set(shared.map((c) => c.profile.harness))];
  return {
    freeSlots: Math.min(64, freeSlots),
    projects,
    check,
    report(held: number) {
      return {
        os: process.platform,
        arch: process.arch,
        version: version(config),
        isolation: accepting.every((n) => n.machine.isolation === "container")
          ? ("container" as const)
          : ("host" as const),
        maxSessions: Math.max(1, Math.min(64, held + freeSlots)),
        harnesses: harnesses.map((id) => {
          const found = new Set(
            accepting
              .flatMap((n) => n.machine.harnesses.filter((h) => h.id === id))
              .map((h) => h.version),
          );
          return { id: wireId(id), version: found.size === 1 ? [...found][0]! : null };
        }),
      };
    },
    /** What it takes, and what keeps each from starting now. */
    offers(connectionId: string, { repositories }: Pick<Config, "repositories">) {
      const own = projects.filter(
        (p) => p.lictoryConnectionId === connectionId && p.cloneUrl !== nowhere({ config }),
      );
      return {
        url: config.SHIFT_URL,
        agents: shared.slice(0, 100).map((c) => ({
          name: c.profile.name.slice(0, 80),
          harness: wireId(c.profile.harness),
          model: c.profile.model ?? DEFAULT_MODEL,
          wait: stopped ?? why(null, c),
        })),
        repositories: [
          ...own.map((p) => ({ url: p.cloneUrl, wait: anyone(p) })),
          ...(repositories ?? []).map((url) => ({ url, wait: null })),
        ].slice(0, 500),
        anyRepository: repositories === null,
      };
    },
    /** The agent for a session, or why none can start it. */
    choose(p: ProjectRow, harness: string, model: string | null) {
      const fits = shared
        .filter(
          (c) =>
            wireId(c.profile.harness) === harness &&
            (!model || model === (c.profile.model ?? DEFAULT_MODEL)),
        )
        .toSorted(
          (a, b) =>
            Number(b.profile.id === p.defaultProfileId) -
            Number(a.profile.id === p.defaultProfileId),
        )
        .map((c) => ({ profile: c.profile, wait: why(p, c) }));
      return (
        fits.find((f) => !f.wait) ??
        fits[0] ?? {
          profile: null,
          wait: {
            text: `Shift has no shared agent for ${harness}${model ? ` with ${model}` : ""}. Add one in its settings.`,
            until: null,
          },
        }
      );
    },
  };
}
