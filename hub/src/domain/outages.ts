import { nodeReaches, ONLINE_SECONDS, type Attention, type Cause } from "@lictory/shift-contracts";
import { deeds, methods } from "@lictory/shift-contracts/notifications";
import { and, count, eq, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import {
  auditWebhook,
  connection,
  job,
  modelConnection,
  node,
  notification,
  outbox,
  project,
} from "../db/schema.ts";
import { can, readableProjects, type Principal } from "./access.ts";
import { stoppedVersions } from "./agent-versions.ts";
import { openBreakers } from "./breaker.ts";
import { own, type Hub } from "./core.ts";
import { theirs, troubledSignIns, troubleText } from "./machine-sign-ins.ts";
import { hubTrouble, hubWasAway } from "./recovery.ts";
import { branchTroubles } from "./repairs.ts";
import { load } from "./views.ts";

const personal = (method: string) => method === "push" || method === "email";

/** What the hub could not do outside. Alerts are not among it: they show where they should have gone. */
export const failedOutside = (organizationId: string) =>
  and(eq(outbox.organizationId, organizationId), ne(outbox.kind, "notify"));

/** The organization's channels that reach nobody, and those of one person. */
export const failingChannels = (hub: Hub, organizationId: string, userId?: string) =>
  hub.db
    .select({ id: notification.id, method: notification.method, problem: notification.problem })
    .from(notification)
    .where(
      and(
        eq(notification.organizationId, organizationId),
        isNotNull(notification.problem),
        or(
          inArray(notification.method, ["slack", "teams", "webhook"]),
          userId ? eq(notification.userId, userId) : undefined,
        ),
      ),
    );

const GROUPS = 12;
/**
 * What failed for others in the last day, by cause and project: a broken image shows as one line to
 * whoever keeps the platform, though nobody waits for them.
 */
export async function othersFailed(
  hub: Hub,
  p: Extract<Principal, { kind: "person" }>,
  projectId?: string,
): Promise<NonNullable<Attention["others"]>> {
  if (!can(p, "manageOrganization")) return [];
  const groups = await hub.db
    .select({
      cause: sql<Cause>`coalesce(${job.cause}, 'agent')`,
      projectId: job.projectId,
      count: count(),
      error: sql<string | null>`(array_agg(${job.error} order by ${job.stateSince} desc))[1]`,
      ids: sql<string[]>`to_jsonb((array_agg(${job.id} order by ${job.stateSince} desc))[1:3])`,
    })
    .from(job)
    .innerJoin(project, own(project, job.organizationId, job.projectId))
    .where(
      and(
        eq(job.organizationId, p.organizationId),
        readableProjects(p),
        projectId ? eq(job.projectId, projectId) : undefined,
        eq(job.state, "failed"),
        sql`${job.stateSince} > now() - interval '1 day'
          and ${job.requestedBy} is distinct from ${p.userId}
          and (num_nonnulls(${job.requestedBy}, ${job.requestedByToken}) > 0 or ${job.sourceKind} = 'review')
          and ${job.dismissedGeneration} is distinct from ${job.generation}`,
      ),
    )
    .groupBy(sql`1`, job.projectId)
    .orderBy(sql`3 desc, max(${job.stateSince}) desc`)
    .limit(GROUPS);
  const ids = groups.flatMap((g) => g.ids);
  if (!ids.length) return [];
  const rows = await load(hub, p, inArray(job.id, ids), ids.length);
  const views = new Map(rows.map(({ view }) => [view.id, view]));
  return groups.map(({ ids, ...g }) => ({ ...g, jobs: ids.flatMap((id) => views.get(id) ?? []) }));
}

const UNTRIED_MS = 10 * 60_000;
/** The same problems as Settings and Machines, including services with no job in the list. */
export async function outages(
  hub: Hub,
  p: Extract<Principal, { kind: "person" }>,
  projects: { id: string; name: string; connectionId: string | null }[],
) {
  const org = p.organizationId;
  const shared = can(p, "manageConnections");
  const lines: NonNullable<Attention["outages"]> = [];
  if (can(p, "manageOrganization")) {
    for (const line of await hubTrouble(hub)) lines.push({ kind: "hub", ...line });
    const [channels, [audit], [undone]] = await Promise.all([
      failingChannels(hub, org, p.userId),
      hub.db
        .select({ at: auditWebhook.failingSince })
        .from(auditWebhook)
        .where(eq(auditWebhook.organizationId, org)),
      hub.db
        .select({
          n: count(),
          last: sql<string>`(array_agg(${outbox.kind} order by ${outbox.runAt} desc))[1]`,
        })
        .from(outbox)
        .where(and(failedOutside(org), eq(outbox.state, "failed"))),
    ]);
    for (const { id, method, problem } of channels)
      lines.push({
        kind: personal(method) ? "own-channel" : "channel",
        id,
        name: methods[method] + " alerts",
        text: problem!,
      });
    if (audit?.at)
      lines.push({ kind: "audit", id: "audit", name: "Audit webhook", text: "Failing." });
    if (undone!.n)
      lines.push({
        kind: "deliveries",
        id: "deliveries",
        name: "Failed deliveries",
        text: `${undone!.n}, last: ${(deeds[undone!.last] ?? undone!.last).toLowerCase()}.`,
      });
  }
  const down = await openBreakers(hub.db, org);
  for (const kind of ["model", "host"] as const) {
    if (kind === "host" && !shared) continue;
    const table = kind === "model" ? modelConnection : connection;
    const rows = await hub.db
      .select({ id: table.id, name: table.name, problem: table.problem })
      .from(table)
      .where(
        and(
          eq(table.organizationId, org),
          kind === "model"
            ? and(
                eq(modelConnection.enabled, true),
                sql`${modelConnection.removedAt} is null`,
                shared ? undefined : eq(modelConnection.ownerUserId, p.userId),
              )
            : sql`${connection.kind} <> 'lictory' and ${connection.secretId} is not null`,
        ),
      );
    for (const row of rows) {
      const wait =
        kind === "model" ? down(row.id, null) : down(null, { id: row.id, connectionId: row.id });
      const text = row.problem ?? wait?.text;
      if (text)
        lines.push({
          kind,
          id: row.id,
          name: row.name,
          text,
          ...(wait?.until && { until: wait.until }),
        });
    }
  }
  for (const s of await troubledSignIns(hub.db, org, theirs(p)))
    lines.push({
      kind: "sign-in",
      id: `${s.connectionId}:${s.nodeId}`,
      name: s.name,
      text: `${troubleText(s)} on ${s.machine}.`,
    });
  for (const row of projects) {
    if (row.connectionId) continue;
    const wait = down(null, { id: row.id, connectionId: null });
    // Only a job can try it again. Long untried, none needs it, and nobody knows whether it is down.
    if (wait && Date.parse(wait.until!) > Date.now() - UNTRIED_MS)
      lines.push({
        kind: "repository",
        id: row.id,
        name: row.name,
        text: wait.text,
        ...(wait.until && { until: wait.until }),
      });
  }
  const seen = new Set<string>();
  if (projects.length)
    for (const { project: row, text } of await branchTroubles(
      hub.db,
      and(
        eq(project.organizationId, org),
        inArray(
          project.id,
          projects.map((r) => r.id),
        ),
      ),
    )) {
      if (!seen.has(row.id)) lines.push({ kind: "branch", id: row.id, name: row.name, text });
      seen.add(row.id);
    }
  if (can(p, "readFleet")) {
    const offline = sql<boolean>`${node.lastSeenAt} <= now() - make_interval(secs => ${ONLINE_SECONDS})`;
    const machines = await hub.db
      .select({
        id: node.id,
        name: node.name,
        poolId: node.poolId,
        reach: node.reach,
        machine: node.machine,
        refusing: node.refusing,
        lastError: node.lastError,
        running: sql<number>`(select count(*)::int from attempt a where a.organization_id=${org} and a.machine_id="machine"."id" and a.state in ('assigned','running','waiting'))`,
        offline,
      })
      .from(node)
      .where(and(eq(node.organizationId, org), eq(node.state, "active")));
    type Machine = (typeof machines)[number];
    const tools = (m: Machine) => m.machine.harnesses.map((h) => h.id);
    /** Whether every job of one machine may run on the other. */
    const covers = (other: Machine, m: Machine) =>
      !other.offline &&
      !other.refusing &&
      !other.machine.updating &&
      other.running < other.machine.slots &&
      other.poolId === m.poolId &&
      nodeReaches.indexOf(other.reach) >= nodeReaches.indexOf(m.reach) &&
      tools(m).every((t) => tools(other).includes(t));
    for (const s of await stoppedVersions(hub.db, org))
      lines.push({
        kind: "agent-version",
        id: s.tool,
        name: `${s.label} ${s.version}`,
        text: `Failed on ${s.machine}. ${s.reason.split("\n")[0]!.slice(0, 200)}`,
      });
    // Right after a restart no machine had the time to say that it is here.
    const early = machines.some((m) => m.offline) && (await hubWasAway(hub));
    for (const m of machines)
      if (m.offline ? !early : m.refusing && !m.machine.updating)
        lines.push({
          kind: "machine",
          id: m.id,
          name: m.name,
          text: !m.offline
            ? `Refusing new jobs.${m.lastError ? ` ${m.lastError.message.split("\n")[0]!.slice(0, 200)}` : ""}`
            : machines.some((other) => covers(other, m))
              ? "Offline. Another machine can take its jobs."
              : "Offline.",
        });
  }
  return lines;
}
