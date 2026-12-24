import { isDeepStrictEqual } from "node:util";
import {
  agentPackages,
  codingTools,
  compareVersions,
  NPM_REGISTRY,
  ONLINE_SECONDS,
  type AgentOrder,
  type AgentRelease,
  type AgentStep,
  type CodingTool,
} from "@lictory/shift-contracts";
import type { AgentVersionsView, MachineAgentView } from "@lictory/shift-contracts/api";
import { and, asc, eq, isNull, ne, notInArray, sql } from "drizzle-orm";
import type { Executor } from "../db/client.ts";
import { agent, agentVersions, attempt, job, node, type MachineAgent } from "../db/schema.ts";
import { can, refresh, requireCan, actor, type Principal } from "./access.ts";
import { logError, own, ShiftError, write, type Hub, type Write } from "./core.ts";
import { listVersions, readVersion } from "./registry.ts";
import { organizationRules } from "./settings.ts";

// Which version of each coding agent a machine's next job gets. The hub decides, and machines hold what
// it names. A version that no machine of a pool has run a job with goes to one of them first, whoever
// asked for it. The others follow once a job there ended well.

export type VersionsRow = typeof agentVersions.$inferSelect;
type NodeRow = typeof node.$inferSelect;
type Self = Pick<NodeRow, "id" | "poolId" | "name" | "machine" | "agents">;
export const toolIds = Object.keys(agentPackages) as CodingTool[];

/** How long a vendor's newest is out before `automatic` takes it, where the vendor calls none stable. */
const RIPE_MS = 2 * 86_400_000;
const HOUR_MS = 3_600_000;
/** As many versions that ran on a machine are remembered. */
const RAN = 5;
const remember = (version: string, ran: string[]) =>
  [version, ...ran.filter((v) => v !== version)].slice(0, RAN);
const CHECK_MS = 6 * HOUR_MS;
const RETRY_MS = 10 * 60_000;
const newer = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && (!b || compareVersions(a, b) > 0);

/** What an organization starts with, before the hub looked at the registry. */
const blank = (organizationId: string, tool: CodingTool): VersionsRow => ({
  organizationId,
  tool,
  mode: "automatic",
  version: null,
  taken: null,
  stable: null,
  newest: null,
  releases: [],
  stopped: {},
  checkedAt: null,
  nextCheckAt: new Date(0),
  problem: null,
});
async function versionsOf(tx: Executor, organizationId: string): Promise<VersionsRow[]> {
  const rows = await tx
    .select()
    .from(agentVersions)
    .where(eq(agentVersions.organizationId, organizationId));
  return toolIds.map((id) => rows.find((r) => r.tool === id) ?? blank(organizationId, id));
}

/** What `automatic` takes. */
export const due = (
  { stable, releases }: Pick<VersionsRow, "stable" | "releases">,
  now = Date.now(),
) =>
  stable
    ? releases.find((r) => !newer(r.version, stable))
    : (releases.find((r) => Date.parse(r.publishedAt) <= now - RIPE_MS) ?? releases.at(-1));

/** What every machine is to have in the end. Null: nothing is known, or nothing is left. */
export function wanted(
  row: Pick<VersionsRow, "mode" | "version" | "taken" | "stable" | "releases" | "stopped">,
  now = Date.now(),
): string | null {
  const { mode, version, taken, stable, stopped } = row;
  if (mode === "off") return null;
  if (mode !== "automatic") return version && !stopped[version] ? version : null;
  const releases = row.releases.filter((r) => !stopped[r.version]);
  const { version: ripe } = due({ stable, releases }, now) ?? {};
  return newer(taken, ripe) && !stopped[taken!] ? taken : (ripe ?? null);
}
const complete = (row: VersionsRow, version: string | null) =>
  row.releases.find((r): r is AgentRelease => r.version === version && !!r.parts);

/** Another machine of the pool. `stuck`: it cannot download, so it does not hold up the rest. */
export type Other = { agent: MachineAgent | undefined; online: boolean; stuck: boolean };
/** A job ended well with this version there, or none failed because of it for an hour. */
const settled = (a: MachineAgent | undefined, version: string, now: number) =>
  !!a && (a.ran.includes(version) || (a.use === version && now - Date.parse(a.since) > HOUR_MS));
/** It is there, or on its way, and the others wait for what comes of it. */
const goesFirst = ({ agent: a, online, stuck }: Other, version: string) =>
  online && !stuck && (a?.next === version || a?.use === version);

/**
 * Moves one coding agent of one machine by one step. Without `others` it says when it needs them: `turn`.
 * A version that failed comes back as `stop`.
 */
export function step(
  row: VersionsRow,
  machine: Self["machine"],
  before: MachineAgent | undefined,
  others: Other[] | null,
  now = Date.now(),
): { agent?: MachineAgent; stop?: { version: string; reason: string }; turn?: true } {
  const copies = machine.agents?.filter((c) => c.id === row.tool);
  const fromImage = machine.harnesses.some((h) => h.id === row.tool && !h.installed);
  if (row.mode === "off" || fromImage) return {};
  // It says nothing of its agents while its Docker is away, and still has them.
  if (!copies) return before ? { agent: before } : {};
  const since = new Date(now).toISOString();
  const agent = before ?? { use: null, since, ran: [], previous: null, next: null };
  const { use, previous, next, ran } = agent;
  const back = row.mode === "held";
  const proven = use !== null && ran.includes(use);

  const bad = copies.find(
    (c) =>
      c.state === "failed" &&
      !c.unreached &&
      !row.stopped[c.version] &&
      (c.version === next || (c.version === use && !proven)),
  );
  if (bad) return { agent, stop: { version: bad.version, reason: bad.error ?? "Not installed." } };
  if (use && row.stopped[use] && !proven && previous)
    return { agent: { ...agent, use: previous, since, previous: null, next: null } };

  const target = wanted(row, now);
  const stay = { agent: next ? { ...agent, next: null } : agent };
  if (!target || target === use) return stay;
  // It works here. Trouble elsewhere is no reason to take it away.
  if (row.mode === "automatic" && use && row.stopped[use] && newer(use, target)) return stay;

  const ready = (v: string | null) =>
    !!complete(row, v) && copies.some((c) => c.version === v && c.state === "ready");
  // Who goes back to it says that it works.
  if (back && ready(target))
    return {
      agent: { use: target, since, ran: remember(target, ran), previous: use, next: null },
    };
  if (next && (next === target || !use) && ready(next))
    return {
      agent: {
        ...agent,
        use: next,
        since,
        // One that worked, if there is one.
        previous:
          use && !row.stopped[use] && (ran.includes(use) || !previous || !ran.includes(previous))
            ? use
            : previous,
        next: null,
      },
    };
  if (next === target || !complete(row, target)) return { agent };
  const go = { agent: { ...agent, next: target } };
  if (back || ran.includes(target)) return go;
  if (!others) return { agent, turn: true };
  if (others.some((o) => settled(o.agent, target, now))) return go;
  if (!others.some((o) => goesFirst(o, target))) return go;
  if (use) return stay;
  // A new machine starts with what the others use.
  const usual = others.find(
    ({ agent: a }) => a?.use && a.use !== target && !row.stopped[a.use] && complete(row, a.use),
  )?.agent?.use;
  return { agent: { ...agent, next: usual ?? target } };
}

/** What the next job on a machine can use: what its image brings, and the chosen version of the others. */
const usable = (rows: VersionsRow[], machine: Self["machine"], agents: NodeRow["agents"]) => [
  ...machine.harnesses.filter(
    (h) => !h.installed && rows.find((r) => r.tool === h.id)?.mode !== "off",
  ),
  ...toolIds.flatMap((id) => {
    const version = agents[id]?.use;
    const ready = machine.agents?.some(
      (c) => c.id === id && c.version === version && c.state === "ready",
    );
    return version && ready ? [{ id, version, installed: true as const }] : [];
  }),
];

const inService = notInArray(node.state, ["quarantined", "removed"]);
const isStuck = (copies: Self["machine"]["agents"] | null, tool: CodingTool, a?: MachineAgent) =>
  !!copies?.some((c) => c.id === tool && c.version === a?.next && c.unreached);
/** The other machines of its pool. Until the transaction ends no second one reads them to go first. */
async function othersOf(w: Write, self: Self) {
  await w.tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`agents:${self.poolId}`}))`);
  const rows = await w.tx
    .select({
      agents: node.agents,
      copies: sql<NonNullable<Self["machine"]["agents"]> | null>`${node.machine}->'agents'`,
      online: sql<boolean>`${node.lastSeenAt} > now() - make_interval(secs => ${ONLINE_SECONDS})`,
    })
    .from(node)
    .where(
      and(
        eq(node.organizationId, w.organizationId),
        eq(node.poolId, self.poolId),
        ne(node.id, self.id),
        inService,
      ),
    );
  return (tool: CodingTool): Other[] =>
    rows.map(({ agents, copies, online }) => ({
      agent: agents[tool],
      online,
      stuck: isStuck(copies, tool, agents[tool]),
    }));
}

/** A job ended well here with what it runs now. Whether a helper did anything in it nobody knows. */
async function prove(w: Write, self: Self, agents: NodeRow["agents"]) {
  const open = toolIds.filter((id) => agents[id]?.use && !agents[id].ran.includes(agents[id].use));
  if (!open.length) return;
  const [found] = await w.tx
    .select({
      tools: sql<CodingTool[]>`coalesce(to_jsonb(array_agg(distinct t.tool)), '[]')`,
    })
    .from(attempt)
    .innerJoin(job, own(job, w.organizationId, attempt.jobId))
    .innerJoin(agent, own(agent, w.organizationId, job.agentId))
    .innerJoin(
      sql`jsonb_to_recordset(${JSON.stringify(open.map((tool) => ({ tool, version: agents[tool]!.use, since: agents[tool]!.since })))}::jsonb) as t(tool text, version text, since timestamptz)`,
      sql`${agent.codingTool} = t.tool and ${attempt.agents}->>t.tool = t.version and ${attempt.endedAt} >= t.since`,
    )
    .where(
      and(
        eq(attempt.organizationId, w.organizationId),
        eq(attempt.nodeId, self.id),
        eq(attempt.state, "completed"),
      ),
    );
  for (const tool of found!.tools) {
    const its = agents[tool]!;
    agents[tool] = { ...its, ran: remember(its.use!, its.ran) };
  }
}

async function stop(
  w: Write,
  tool: CodingTool,
  version: string,
  how: { nodeId: string; machine: string; reason: string; jobId?: string },
) {
  const at = new Date().toISOString();
  const entry = { ...how, reason: how.reason.slice(0, 1000), at };
  // An older version may be needed now, and the hub has to look up what belongs to it.
  await w.tx
    .update(agentVersions)
    .set({
      stopped: sql`${agentVersions.stopped} || ${JSON.stringify({ [version]: entry })}::jsonb`,
      nextCheckAt: sql`now()`,
    })
    .where(and(eq(agentVersions.organizationId, w.organizationId), eq(agentVersions.tool, tool)));
  await w.audit(
    { kind: "system", id: "shift", name: "Shift" },
    "coding_agent.stop",
    { kind: "coding_agent", id: tool, name: `${codingTools[tool].label} ${version}` },
    { version, machine: how.machine, reason: entry.reason },
    "failed",
  );
  return entry;
}

/** What a machine has now, by what its organization wants. The caller holds its row and saves it. */
export async function settle(
  w: Write,
  self: Self,
  rows?: VersionsRow[],
): Promise<Pick<NodeRow, "machine" | "agents">> {
  rows ??= await versionsOf(w.tx, w.organizationId);
  const agents = { ...self.agents };
  await prove(w, self, agents);
  let others: Awaited<ReturnType<typeof othersOf>> | undefined;
  for (const row of rows) {
    // At most: it failed, back to the last one, on to another, which is there already.
    for (let i = 0; i < 6; i++) {
      const before = agents[row.tool];
      const next = step(row, self.machine, before, others?.(row.tool) ?? null);
      // Always before a version is written down as stopped, or two machines could wait for each other.
      if (next.turn || next.stop) others ??= await othersOf(w, self);
      if (next.turn) continue;
      if (next.stop) {
        const { version, reason } = next.stop;
        const entry = await stop(w, row.tool, version, {
          nodeId: self.id,
          machine: self.name,
          reason,
        });
        row.stopped = { ...row.stopped, [version]: entry };
        continue;
      }
      if (next.agent) agents[row.tool] = next.agent;
      else delete agents[row.tool];
      if (isDeepStrictEqual(before, next.agent)) break;
    }
  }
  return { machine: { ...self.machine, harnesses: usable(rows, self.machine, agents) }, agents };
}
/** The same for a machine that did not ask. */
export async function settleNow<T extends NodeRow>(
  w: Write,
  row: T,
  versions?: VersionsRow[],
): Promise<T> {
  const next = { ...row, ...(await settle(w, row, versions)) };
  if (!isDeepStrictEqual([row.machine, row.agents], [next.machine, next.agents]))
    await w.tx
      .update(node)
      .set({ machine: next.machine, agents: next.agents })
      .where(own(node, w.organizationId, row.id));
  return next;
}

/** What a machine is to hold. Undefined: it cannot install any. */
export async function orderFor(
  w: Write,
  { machine, agents }: Pick<NodeRow, "machine" | "agents">,
): Promise<AgentOrder | undefined> {
  if (!machine.agents) return undefined;
  const [rows, { agentRegistry }, chosen] = await Promise.all([
    versionsOf(w.tx, w.organizationId),
    organizationRules(w.tx, w.organizationId),
    w.tx
      .selectDistinct({ tool: agent.codingTool })
      .from(agent)
      .where(and(eq(agent.organizationId, w.organizationId), isNull(agent.archivedAt))),
  ]);
  const used = new Set(chosen.map((c) => c.tool));
  const versions = rows
    .toSorted((a, b) => Number(used.has(b.tool)) - Number(used.has(a.tool)))
    .flatMap((row) => {
      const { use, next, previous } = agents[row.tool] ?? {};
      return [use ?? next, next, previous].flatMap((version, urgency) => {
        const release = complete(row, version ?? null);
        return release ? [{ id: row.tool, ...release, urgency }] : [];
      });
    })
    .toSorted((a, b) => a.urgency - b.urgency)
    .map((v) => {
      const { urgency: _, ...release } = v;
      return release;
    });
  const unique = versions.filter(
    (v, i) => versions.findIndex((o) => o.id === v.id && o.version === v.version) === i,
  );
  return { registry: agentRegistry ?? NPM_REGISTRY, versions: unique };
}

/** The versions a job gets. */
export const assignedVersions = (
  { agents }: Pick<NodeRow, "agents">,
  tools: readonly CodingTool[],
) =>
  [...new Set(tools)].flatMap((id) => {
    const { use, ran, previous } = agents[id] ?? {};
    return use
      ? [{ id, version: use, ...(!ran!.includes(use) && previous && { unproven: true }) }]
      : [];
  });

/**
 * An agent did nothing at all. When its version is new on that machine, the version is to blame: it
 * stops, and the text says how the job goes on. Null: something else is the matter.
 */
export async function blameVersion(
  w: Write,
  held: Pick<typeof attempt.$inferSelect, "nodeId" | "agents" | "jobId">,
  tool: CodingTool,
): Promise<string | null> {
  const version = held.agents[tool];
  if (!version) return null;
  const [at] = await w.tx
    .select({ name: node.name, agents: node.agents })
    .from(node)
    .where(own(node, w.organizationId, held.nodeId));
  const here = at?.agents[tool];
  if (here?.use === version && !here.ran.includes(version) && here.previous) {
    const reason = "The agent did not begin its first job.";
    await stop(w, tool, version, {
      nodeId: held.nodeId,
      machine: at!.name,
      reason,
      jobId: held.jobId,
    });
    await w.notify("node", held.nodeId);
    const { label } = codingTools[tool];
    return `${label} ${version} does not begin on ${at!.name}. The job goes on with ${here.previous}.`;
  }
  // It does not begin with the earlier version either, so the job is the reason.
  await w.tx
    .update(agentVersions)
    .set({
      stopped: sql`coalesce((select jsonb_object_agg(key, value) from jsonb_each(${agentVersions.stopped})
        where value->>'jobId' is distinct from ${held.jobId}), '{}')`,
    })
    .where(
      and(
        eq(agentVersions.organizationId, w.organizationId),
        eq(agentVersions.tool, tool),
        sql`${agentVersions.stopped} @? ${`$.* ? (@.jobId == ${JSON.stringify(held.jobId)})`}::jsonpath`,
      ),
    );
  return null;
}

// ------------------------------------------------------------- the registry

const KEPT = 30;
/** Asks the registry for one coding agent and keeps what machines may need. `also`: a version somebody named. */
export async function checkVersions(
  hub: Hub,
  org: string,
  tool: CodingTool,
  also?: string,
): Promise<void> {
  const { agentRegistry } = await organizationRules(hub.db, org);
  const registry = agentRegistry ?? NPM_REGISTRY;
  const known = (await versionsOf(hub.db, org)).find((r) => r.tool === tool)!;
  const machines = await hub.db
    .select({ agent: sql<MachineAgent | null>`${node.agents}->${tool}` })
    .from(node)
    .where(and(eq(node.organizationId, org), ne(node.state, "removed")));
  const needed = new Set(
    [
      also,
      known.version,
      known.taken,
      ...machines.flatMap(({ agent: a }) => [a?.use, a?.next, a?.previous]),
    ].filter((v) => typeof v === "string"),
  );
  let problem: string | null = null;
  let found: Pick<VersionsRow, "releases" | "newest" | "stable"> | undefined;
  try {
    const { releases: all, newest, stable } = await listVersions(registry, tool);
    if (also && !all.some((r) => r.version === also))
      throw new ShiftError("not_found", `The registry has no ${agentPackages[tool].name}@${also}.`);
    if (!all.length)
      throw new ShiftError(
        "unavailable",
        `${new URL(registry).host} lists no version of ${agentPackages[tool].name} with its date and checksum.`,
      );
    const releases = all
      .filter((r, i) => i < KEPT || r.version === stable || needed.has(r.version))
      .map((r) => {
        const { parts } = known.releases.find((k) => k.integrity === r.integrity) ?? {};
        return parts ? { ...r, parts } : r;
      });
    // The vendor took it back, and a machine still has it.
    for (const old of known.releases)
      if (needed.has(old.version) && !releases.some((r) => r.version === old.version))
        releases.push(old);
    const target = wanted({ ...known, stable, releases });
    await Promise.all(
      releases.map(async (release) => {
        const { version, integrity } = release;
        if (release.parts || !(needed.has(version) || version === target || newer(version, target)))
          return;
        try {
          const read = await readVersion(registry, tool, version);
          if (read.integrity !== integrity)
            throw new ShiftError("unavailable", `The registry says two things about ${version}.`);
          release.parts = read.parts;
        } catch (error) {
          if (!(error instanceof ShiftError)) throw error;
          if (version === also) throw error;
          if (version === target) problem = error.message;
        }
      }),
    );
    found = { releases, newest, stable };
  } catch (error) {
    if (!(error instanceof ShiftError) || also) throw error;
    problem = error.message;
  }
  await write(hub, org, async (w) => {
    const values = {
      ...found,
      ...(found && { checkedAt: new Date() }),
      nextCheckAt: new Date(Date.now() + (problem ? RETRY_MS : CHECK_MS)),
      problem,
    };
    await w.tx
      .insert(agentVersions)
      .values({ organizationId: org, tool, ...values })
      .onConflictDoUpdate({
        target: [agentVersions.organizationId, agentVersions.tool],
        set: values,
      });
    if (known.newest !== (found?.newest ?? known.newest) || known.problem !== problem)
      await w.notify("node", org);
  });
}

/** Each organization's coding agents, a few times a day. */
export async function lookForVersions(hub: Hub): Promise<void> {
  const due = await hub.db.execute<{ organizationId: string; tool: CodingTool }>(sql`
    with missing as (
      insert into agent_versions (organization_id, tool, next_check_at)
      select o.id, t.tool, now() + interval '10 minutes' from organization o
        cross join jsonb_array_elements_text(${JSON.stringify(toolIds)}::jsonb) as t(tool)
        where not exists (select 1 from agent_versions v where v.organization_id = o.id and v.tool = t.tool)
      on conflict do nothing returning organization_id, tool
    ), due as (
      update agent_versions set next_check_at = now() + interval '10 minutes'
      where (organization_id, tool) in (
        select organization_id, tool from agent_versions where next_check_at <= now() and mode <> 'off'
        order by next_check_at limit 50 for update skip locked)
      returning organization_id, tool
    )
    select organization_id as "organizationId", tool from missing union all select * from due`);
  // All of one organization together: a new machine first installs what jobs use, once the hub knows it.
  for (const [organizationId, its] of Map.groupBy(due, (d) => d.organizationId))
    await Promise.all(
      its.map(({ tool }) =>
        checkVersions(hub, organizationId, tool).catch((error: unknown) =>
          logError(error, { task: "agent versions", organizationId, tool }),
        ),
      ),
    );
}

export async function checkNow(hub: Hub, principal: Principal): Promise<void> {
  requireCan(principal, principal.kind === "service" ? "operateMachines" : "manageFleet");
  await Promise.all(toolIds.map((id) => checkVersions(hub, principal.organizationId, id)));
}

// ----------------------------------------------------------- what people do

/** The version most machines had before. Null: they went back already, or never had another. */
function backFrom(machines: Pick<NodeRow, "agents">[], tool: CodingTool): string | null {
  const times = new Map<string, number>();
  for (const { agents } of machines) {
    const { use, previous } = agents[tool] ?? {};
    if (previous && newer(use, previous)) times.set(previous, (times.get(previous) ?? 0) + 1);
  }
  return [...times].toSorted((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

export async function changeAgent(
  hub: Hub,
  principal: Principal,
  tool: CodingTool,
  input: AgentStep,
): Promise<void> {
  const org = principal.organizationId;
  const needs = principal.kind === "service" ? "operateMachines" : "manageFleet";
  requireCan(principal, needs);
  const known = (await versionsOf(hub.db, org)).find((r) => r.tool === tool)!;
  const names = input.step === "fix" ? input.version : null;
  if (names ? !complete(known, names) : input.step === "update" && !complete(known, known.newest))
    await checkVersions(hub, org, tool, names ?? undefined);
  await write(hub, org, async (w) => {
    const by = await refresh(w.tx, principal);
    requireCan(by, needs);
    // Machines before versions, as in a heartbeat.
    const machines = await w.tx
      .select()
      .from(node)
      .where(and(eq(node.organizationId, org), ne(node.state, "removed")))
      .orderBy(asc(node.id))
      .for("update");
    await w.tx.insert(agentVersions).values({ organizationId: org, tool }).onConflictDoNothing();
    const [row] = await w.tx
      .select()
      .from(agentVersions)
      .where(and(eq(agentVersions.organizationId, org), eq(agentVersions.tool, tool)))
      .for("update");
    const next = stepped(row!, input, backFrom(machines, tool));
    await w.tx
      .update(agentVersions)
      .set({ ...next, ...(row!.mode === "off" && { nextCheckAt: new Date() }) })
      .where(and(eq(agentVersions.organizationId, org), eq(agentVersions.tool, tool)));
    const versions = await versionsOf(w.tx, org);
    for (const machine of machines) await settleNow(w, machine, structuredClone(versions));
    await w.audit(
      actor(by),
      `coding_agent.${input.step}`,
      { kind: "coding_agent", id: tool, name: codingTools[tool].label },
      { version: next.version ?? next.taken ?? null, from: wanted(row!) },
    );
    await w.notify("node", org);
    await w.notify("work", org);
  });
}

type Policy = Pick<VersionsRow, "mode" | "version" | "taken" | "stopped">;
function stepped(row: VersionsRow, input: AgentStep, back: string | null): Policy {
  /** Whoever takes a version wants it tried again. */
  const again = (version: string) => {
    const { [version]: _, ...stopped } = row.stopped;
    return stopped;
  };
  const { stopped } = row;
  switch (input.step) {
    case "update": {
      const version = row.newest;
      if (!complete(row, version))
        throw new ShiftError(
          "conflict",
          row.problem ?? "The hub knows no version yet. Check for one first.",
        );
      return row.mode === "fixed"
        ? { mode: "fixed", version, taken: null, stopped: again(version!) }
        : { mode: "automatic", version: null, taken: version, stopped: again(version!) };
    }
    case "back":
      if (!back) throw new ShiftError("conflict", "No machine has an earlier version.");
      return { mode: "held", version: back, taken: null, stopped };
    case "fix":
      return {
        mode: "fixed",
        version: input.version,
        taken: null,
        stopped: again(input.version),
      };
    case "automatic":
      // One that was fixed above what is due stays until the vendor gets there.
      return {
        mode: "automatic",
        version: null,
        taken: row.mode === "fixed" ? row.version : null,
        stopped,
      };
    case "off":
      return { mode: "off", version: null, taken: null, stopped };
  }
}

// ----------------------------------------------------------- what people see

/** The version the organization wants and does not get. */
function refused(row: VersionsRow) {
  const target = wanted(row);
  const version =
    row.mode === "automatic"
      ? Object.keys(row.stopped)
          .filter((v) => newer(v, target))
          .toSorted((a, b) => compareVersions(b, a))[0]
      : row.mode === "fixed" && row.version && row.stopped[row.version]
        ? row.version
        : undefined;
  return version ? { version, ...row.stopped[version]! } : null;
}
/** Versions that stopped, for the list of what is wrong and for whoever is on call. */
export async function stoppedVersions(tx: Executor, org: string) {
  return (await versionsOf(tx, org)).flatMap((row) => {
    const stopped = refused(row);
    return stopped ? [{ tool: row.tool, label: codingTools[row.tool].label, ...stopped }] : [];
  });
}
/** What an organization turned off, and why a machine may have none. */
export async function agentModesOf(tx: Executor, org: string) {
  const rows = await tx
    .select({
      tool: agentVersions.tool,
      mode: agentVersions.mode,
      problem: agentVersions.problem,
      stopped: sql<boolean>`${agentVersions.stopped} <> '{}'`,
    })
    .from(agentVersions)
    .where(eq(agentVersions.organizationId, org));
  return new Map(rows.map((r) => [r.tool, r]));
}

type Shown = Self & { online: boolean };
export async function readVersions(
  hub: Hub,
  principal: Principal,
  machines: Shown[],
): Promise<{
  registry: string;
  agents: AgentVersionsView[];
  of: (machine: Shown) => MachineAgentView[];
}> {
  const [rows, { agentRegistry }] = await Promise.all([
    versionsOf(hub.db, principal.organizationId),
    organizationRules(hub.db, principal.organizationId),
  ]);
  const may = can(principal, principal.kind === "service" ? "operateMachines" : "manageFleet");
  const now = Date.now();
  const agents = rows.map((row): AgentVersionsView => {
    const version = wanted(row, now);
    const newest = row.releases.find((r) => r.version === row.newest);
    const ripe = newest && Date.parse(newest.publishedAt) + RIPE_MS;
    const stopped = refused(row);
    return {
      id: row.tool,
      mode: row.mode,
      version: row.mode === "held" || row.mode === "fixed" ? row.version : version,
      newest: row.newest,
      publishedAt: newest?.publishedAt ?? null,
      due:
        row.mode === "automatic" && !row.stable && newer(row.newest, version) && ripe! > now
          ? new Date(ripe!).toISOString()
          : null,
      back: may && row.mode !== "off" ? backFrom(machines, row.tool) : null,
      stopped,
      checkedAt: row.checkedAt?.toISOString() ?? null,
      problem: row.mode === "off" ? null : row.problem,
      choices: row.releases.slice(0, KEPT).map((r) => r.version),
    };
  });
  /** The machine of a pool that has a version before the others. */
  const firsts = new Map<string, string>();
  for (const row of rows) {
    const target = wanted(row, now);
    for (const { poolId, name, agents: its, machine, online } of machines) {
      const a = its[row.tool];
      const stuck = isStuck(machine.agents, row.tool, a);
      if (target && goesFirst({ agent: a, online, stuck }, target))
        firsts.set(`${poolId} ${row.tool}`, name);
    }
  }
  const of = ({ id, poolId, agents: its, machine }: Shown) =>
    rows.map((row): MachineAgentView => {
      const tool = row.tool;
      if (row.mode === "off") return { id: tool, version: null, state: "off" };
      const brought = machine.harnesses.find((h) => h.id === tool && !h.installed);
      if (brought) return { id: tool, version: brought.version, state: "image" };
      const { use = null, next = null } = its[tool] ?? {};
      const copy = machine.agents?.find((c) => c.id === tool && c.version === (next ?? use));
      const here = refused(row);
      if (copy?.state === "failed")
        return { id: tool, version: use, state: "failed", next, error: copy.error ?? null };
      if (here && here.nodeId === id && use !== here.version)
        return { id: tool, version: use, state: "failed", next: here.version, error: here.reason };
      if (next) return { id: tool, version: use, state: "installing", next };
      const target = wanted(row, now);
      if (!use) return { id: tool, version: null, state: "none" };
      return target && target !== use && !(row.stopped[use] && newer(use, target))
        ? {
            id: tool,
            version: use,
            state: "waiting",
            next: target,
            first: firsts.get(`${poolId} ${tool}`) ?? null,
          }
        : { id: tool, version: use, state: "current" };
    });
  return { registry: agentRegistry ?? NPM_REGISTRY, agents, of };
}
