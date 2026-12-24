import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { ONLINE_SECONDS, signInLink } from "@lictory/shift-contracts";
import { deeds, events, methods, type EventKind } from "@lictory/shift-contracts/notifications";
import {
  auditWebhook,
  breaker,
  change,
  connection,
  job,
  modelConnection,
  node,
  outbox,
  project,
  schedule,
} from "../db/schema.ts";
import { attention, summary } from "../domain/attention.ts";
import { stoppedVersions } from "../domain/agent-versions.ts";
import { availability, queued } from "../domain/eligibility.ts";
import { listBudgets } from "../domain/budgets.ts";
import { can, readableProjects, type Person } from "../domain/access.ts";
import { branchTroubles } from "../domain/repairs.ts";
import { theirs, troubledSignIns, troubleText } from "../domain/machine-sign-ins.ts";
import { hubTrouble } from "../domain/recovery.ts";
import { failedOutside, failingChannels } from "../domain/outages.ts";
import { own, type Hub } from "../domain/core.ts";
import { jobName } from "../domain/jobs.ts";
import { personal, type Channel } from "./channels.ts";
import type { Notice } from "./send.ts";

type Item = Notice["items"][number];
export type Alert = {
  /** It is told again when there is a new one. */
  keys: string[];
  kind: EventKind;
  item: Item;
  /** Set for what ends by itself or by a person's hand: the end is told once, under the same name. */
  incident?: string;
};
const scope = (c: Channel) => ({ mine: c.preferences.mine, projectId: c.projectId ?? undefined });
const url = (hub: Hub, path: string) => new URL(path, hub.config.SHIFT_URL).href;
const about = (hub: Hub, jobId: string, name: string, projectId: string): Item => ({
  name,
  jobId,
  projectId,
  link: url(hub, "/jobs/" + jobId),
});

// Only identifiers and fixed vocabulary leave the hub. Even a job title may be a pasted command.
export async function current(hub: Hub, p: Person, c: Channel) {
  const org = p.organizationId;
  const { mine, kinds } = c.preferences;
  const wants = (...choices: EventKind[]) => choices.some((k) => kinds.includes(k));
  const alerts: Alert[] = [];
  /** What was looked at. Anything else that is missing here may still go on. */
  const looked = new Set<EventKind>();
  const add = (kind: EventKind, key: string | string[], item: Item, incident?: string) =>
    alerts.push({
      keys: [key].flat().map((k) => kind + ":" + k),
      kind,
      item,
      ...(incident && { incident: kind + ":" + incident }),
    });
  const status = (
    kind: EventKind,
    key: string | string[],
    name: string,
    path: string,
    incident = String(key),
  ) => add(kind, key, { name, link: url(hub, path) }, incident);
  let count: number | undefined;
  if (wants("question", "permission", "change_ready", "change_blocked")) {
    const a = await attention(hub, p, {
      ...scope(c),
      notifications: personal(c.method) || "channel",
    });
    count = a.total;
    for (const i of a.items) {
      const j = i.job;
      const kind = i.kind === "message" ? "question" : i.kind;
      if (!wants(kind) || kind === "failed") continue;
      const target =
        i.requestId ?? (kind === "question" ? i.since : (j.change.headSha ?? j.generation));
      add(kind, j.id + ":" + target, {
        ...about(hub, j.id, j.name, j.projectId),
        ...(i.requestId && { requestId: i.requestId }),
      });
    }
  }
  if (wants("merged", "completed", "failed")) {
    const rows = await outcomes(hub, p, c, c.since, wants("failed"));
    for (const j of rows) {
      const item = about(hub, j.id, jobName(j.key, j.number), j.projectId);
      if (j.mergedAt && j.mergedAt >= c.since && wants("merged")) add("merged", j.id, item);
      else if (j.state === "completed" && j.stateSince >= c.since && wants("completed"))
        add("completed", j.id + ":" + j.generation, item);
      if (j.state === "failed" && wants("failed"))
        add("failed", j.id + ":" + j.generation, { ...item, cause: j.cause ?? "agent" });
    }
  }
  if (wants("pipeline")) {
    looked.add("pipeline");
    for (const { key, project: r, text } of await branchTroubles(
      hub.db,
      and(readableProjects(p), c.projectId ? eq(project.id, c.projectId) : undefined),
    ))
      status(
        "pipeline",
        r.id + ":" + key,
        r.key + " · " + text,
        "/projects/" + r.id + "/schedules",
      );
  }
  if (wants("schedule")) {
    looked.add("schedule");
    const rows = await hub.db
      .select({ id: schedule.id, projectId: schedule.projectId, key: project.key })
      .from(schedule)
      .innerJoin(project, own(project, org, schedule.projectId))
      .where(
        and(
          eq(schedule.organizationId, org),
          readableProjects(p),
          isNotNull(schedule.problem),
          mine ? eq(schedule.ownerUserId, p.userId) : undefined,
          c.projectId ? eq(schedule.projectId, c.projectId) : undefined,
        ),
      );
    for (const r of rows)
      status(
        "schedule",
        r.id,
        r.key + " · Schedule problem",
        "/projects/" + r.projectId + "/schedules",
      );
  }
  if (wants("budget") && (can(p, "manageBudgets") || can(p, "readUsage"))) {
    for (const b of await listBudgets(hub, p)) {
      if (c.projectId && b.projectId !== c.projectId) continue;
      if (b.projectId && !b.project?.name) continue;
      if (
        b.spent ||
        (b.limitTokens !== null && b.spentTokens >= b.limitTokens * 0.8) ||
        (b.limitMicroUsd !== null && b.spentMicroUsd >= b.limitMicroUsd * 0.8)
      )
        add("budget", b.id + ":" + b.resetsAt + ":" + b.spent, {
          name:
            (b.project?.name ?? "Organization") +
            " · " +
            (b.spent ? "Budget spent" : "80% of budget used"),
          link: url(hub, "/settings/budgets"),
        });
    }
  }
  if (wants("machine") && can(p, "readFleet")) {
    looked.add("machine");
    const jobs = await queued(
      hub.db,
      org,
      and(
        readableProjects(p),
        c.projectId ? eq(job.projectId, c.projectId) : undefined,
        mine ? eq(job.requestedBy, p.userId) : undefined,
      ),
    );
    if (jobs.length) {
      const check = await availability(hub.db, org, [...new Set(jobs.map((j) => j.project.id))]);
      const stuck = new Map<string, { job: (typeof jobs)[number]; count: number }>();
      for (const j of jobs) {
        const { wait, missingTool } = check(j.project, j, j);
        const count = missingTool ? j.jobs : j.overdue;
        // Whatever else a job waits for passes by itself, or has its own alert.
        if (wait?.on !== "machine" || !count) continue;
        const key = "queue:" + j.project.id + ":" + wait.text;
        const same = stuck.get(key);
        if (same) same.count += count;
        else stuck.set(key, { job: j, count });
      }
      for (const [key, { job: j, count }] of stuck) {
        const jobs = jobName(j.project.key, j.number) + (count > 1 ? ` and ${count - 1} more` : "");
        const text = key.slice(("queue:" + j.project.id + ":").length);
        add("machine", key, about(hub, j.id, jobs + " · " + text, j.project.id), "queue");
      }
    }
  }
  if (!c.projectId) {
    if (wants("machine") && can(p, "readFleet")) {
      const offline = sql<boolean>`${node.lastSeenAt} <= now() - make_interval(secs => ${ONLINE_SECONDS})`;
      const rows = await hub.db
        .select({
          id: node.id,
          name: node.name,
          state: node.state,
          offline,
          refusing: sql<boolean>`${node.refusing} and ${node.machine}->>'updating' is null`,
        })
        .from(node)
        .where(and(eq(node.organizationId, org), sql`${node.state} in ('active','draining')`));
      if (rows.length && rows.every((n) => n.state === "draining"))
        status("machine", "draining", "All machines draining · Resume a machine", "/machines");
      for (const n of rows)
        if (n.state === "active" && (n.offline || n.refusing))
          status(
            "machine",
            n.id + ":" + n.offline,
            n.name + (n.offline ? " · Offline" : " · Refusing work"),
            "/machines/" + n.id,
            n.id,
          );
    }
    if (wants("machine") && can(p, "readFleet"))
      for (const s of await stoppedVersions(hub.db, org))
        status(
          "machine",
          `agent:${s.tool}:${s.version}`,
          `${s.label} ${s.version} · Update failed on ${s.machine}`,
          "/machines/agents",
        );
    if (wants("delivery") && can(p, "manageOrganization")) {
      looked.add("delivery");
      for (const line of await hubTrouble(hub)) status("delivery", line.id, line.text, "/");
      const [audit] = await hub.db
        .select({ at: auditWebhook.failingSince })
        .from(auditWebhook)
        .where(eq(auditWebhook.organizationId, org));
      if (audit?.at) status("delivery", "audit", "Audit webhook failing", "/settings/audit");
      const failed = await hub.db
        .select({ kind: outbox.kind, state: outbox.state, at: outbox.runAt })
        .from(outbox)
        .where(
          and(
            failedOutside(org),
            or(
              eq(outbox.state, "failed"),
              sql`${outbox.attempts} >= 3 and ${outbox.state} in ('queued','running')`,
            ),
          ),
        )
        .orderBy(desc(sql`${outbox.state} = 'failed'`), desc(outbox.runAt))
        .limit(200);
      if (failed.length)
        status(
          "delivery",
          // What is still tried says so once for its kind. What Shift gave up on says so once an hour, or a
          // code host that is away would tell of every job.
          failed.map((f) =>
            [
              "effects",
              f.kind,
              ...(f.state === "failed" ? [f.at.toISOString().slice(0, 13)] : []),
            ].join(":"),
          ),
          (deeds[failed[0]!.kind] ?? failed[0]!.kind) +
            " · Failed" +
            (failed.length > 1 ? ` and ${failed.length - 1} more` : ""),
          "/settings/deliveries",
          "effects",
        );
      for (const other of await failingChannels(hub, org))
        if (other.id !== c.id)
          status(
            "delivery",
            "channel:" + other.id,
            methods[other.method] + " alerts failing",
            "/settings/channels",
          );
    }
  }
  if (wants("connection")) {
    looked.add("connection");
    const down = await hub.db
      .select({ key: breaker.key })
      .from(breaker)
      .where(and(eq(breaker.organizationId, org), isNotNull(breaker.until)));
    const ids = new Set(down.map((d) => d.key));
    const check = (r: { id: string; name: string; problem: boolean }, path: string) => {
      if (r.problem || ids.has(r.id)) status("connection", r.id, r.name + " · Down", path);
    };
    if (ids.size)
      for (const r of await hub.db
        .select({ id: project.id, name: project.name })
        .from(project)
        .where(
          and(
            readableProjects(p),
            isNull(project.connectionId),
            isNull(project.archivedAt),
            c.projectId ? eq(project.id, c.projectId) : undefined,
            inArray(project.id, [...ids]),
          ),
        ))
        check({ ...r, problem: false }, "/projects/" + r.id);
    if (c.projectId) return { alerts, count, looked };
    const shared = can(p, "manageConnections");
    if (shared) {
      for (const r of await hub.db
        .select({
          id: connection.id,
          name: connection.name,
          problem: sql<boolean>`${connection.problem} is not null`,
        })
        .from(connection)
        .where(eq(connection.organizationId, org)))
        check(r, "/settings/code-hosts");
    }
    for (const r of await hub.db
      .select({
        id: modelConnection.id,
        name: modelConnection.name,
        problem: sql<boolean>`${modelConnection.problem} is not null`,
      })
      .from(modelConnection)
      .where(
        and(
          eq(modelConnection.organizationId, org),
          isNull(modelConnection.removedAt),
          eq(modelConnection.enabled, true),
          or(
            shared ? isNull(modelConnection.ownerUserId) : undefined,
            personal(c.method) ? eq(modelConnection.ownerUserId, p.userId) : undefined,
          ),
        ),
      ))
      check(r, "/settings/agents");
    // A plan in a channel for many says that somebody lets their own run out. Only the company's does.
    const reader = personal(c.method) ? p : { ...p, userId: "" };
    for (const s of await troubledSignIns(hub.db, org, theirs(reader))) {
      const at = s.connectionId + ":" + s.nodeId;
      status(
        "connection",
        at + ":" + s.ended,
        `${s.name} · ${troubleText(s)} · ${s.machine}`,
        signInLink(s.connectionId, s.nodeId),
        at,
      );
    }
  }
  return { alerts, count, looked };
}

function outcomes(hub: Hub, p: Person, c: Channel, since: Date, includeFailures: boolean) {
  return hub.db
    .select({
      id: job.id,
      key: project.key,
      number: job.number,
      projectId: job.projectId,
      generation: job.generation,
      state: job.state,
      stateSince: job.stateSince,
      mergedAt: change.mergedAt,
      cause: job.cause,
    })
    .from(job)
    .innerJoin(project, own(project, p.organizationId, job.projectId))
    .innerJoin(change, and(eq(change.organizationId, p.organizationId), eq(change.jobId, job.id)))
    .where(
      and(
        eq(job.organizationId, p.organizationId),
        readableProjects(p),
        c.projectId ? eq(job.projectId, c.projectId) : undefined,
        c.preferences.mine ? eq(job.requestedBy, p.userId) : undefined,
        or(
          sql`${change.mergedAt} >= ${since.toISOString()}::timestamptz or (${job.state}='completed' and ${job.stateSince} >= ${since.toISOString()}::timestamptz)`,
          includeFailures
            ? sql`${job.state}='failed' and ${job.dismissedGeneration} is distinct from ${job.generation} and ${job.stateSince} >= ${since.toISOString()}::timestamptz`
            : undefined,
        ),
      ),
    );
}

export function message(hub: Hub, items: Alert[], count?: number): Notice {
  const { kind, item, incident } = items[0]!;
  const title =
    kind === "failed"
      ? `${items.length} ${items.length === 1 ? "job" : "jobs"} failed · ${item.cause!.replaceAll("_", " ")}`
      : events[kind];
  return {
    kind,
    title,
    items: items.map((i) => i.item),
    link: items.length === 1 ? item.link : url(hub, "/"),
    count,
    ...(incident &&
      items.every((i) => i.incident === incident) && {
        incident: { key: incident, state: "open" as const },
      }),
  };
}

/** An incident a channel was told of is over. */
export type Over = { key: string; name: string; link: string };
/** Of one kind. */
export const resolved = (hub: Hub, over: Over[]): Notice => {
  const { key, link } = over[0]!;
  const kind = key.slice(0, key.indexOf(":")) as EventKind;
  return {
    kind,
    title: "Resolved · " + events[kind],
    items: over.map(({ name, link }) => ({ name, link })),
    link: over.length === 1 ? link : url(hub, "/"),
    ...(over.length === 1 && { incident: { key, state: "resolved" as const } }),
  };
};

export async function morning(
  hub: Hub,
  p: Person,
  c: Channel,
  since: Date,
): Promise<Notice | null> {
  const filter = scope(c);
  const [s, a, rows] = await Promise.all([
    summary(hub, p, { ...filter, since: since.toISOString() }),
    attention(hub, p, { ...filter, notifications: personal(c.method) || "channel" }),
    outcomes(hub, p, c, since, true),
  ]);
  const waiting = a.counts.question + a.counts.message + a.counts.permission;
  const failed = Object.entries(s.failed).map(
    ([reason, n]) => n + " failed (" + reason.replaceAll("_", " ") + ")",
  );
  if (
    !a.items.some((i) => new Date(i.since) >= since) &&
    !s.finished &&
    !s.merged &&
    !s.waiting &&
    !failed.length &&
    !s.costMicroUsd &&
    !s.unpriced
  )
    return null;
  const cost = s.costMicroUsd === null ? "Cost unknown" : "$" + (s.costMicroUsd / 1e6).toFixed(2);
  const title = [
    "Morning report",
    a.counts.change_ready + " ready",
    waiting + " need an answer",
    ...failed,
    s.merged + " merged",
    s.finished + " finished",
    cost,
    ...(s.unpriced ? [s.unpriced + " unpriced calls"] : []),
  ].join(" · ");
  const links = new Map<string, Item>();
  for (const i of a.items) {
    const j = i.job;
    links.set(
      j.id,
      about(
        hub,
        j.id,
        j.name + " · " + events[i.kind === "message" ? "question" : i.kind],
        j.projectId,
      ),
    );
  }
  for (const j of rows) {
    if ((j.mergedAt && j.mergedAt >= since) || (j.state === "failed" && j.stateSince >= since))
      links.set(
        j.id,
        about(
          hub,
          j.id,
          jobName(j.key, j.number) +
            " · " +
            (j.state === "failed" ? (j.cause ?? "agent") : "Merged"),
          j.projectId,
        ),
      );
  }
  return { kind: "report", title, items: [...links.values()], link: url(hub, "/"), count: a.total };
}
