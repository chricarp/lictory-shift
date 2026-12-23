import { changeMachine } from "@lictory/shift-contracts";
import { and, eq, gt, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import { organization } from "../db/auth-schema.ts";
import { change, job, outbox, project, webhookDelivery } from "../db/schema.ts";
import { loadPerson } from "../domain/access.ts";
import {
  applyObservation,
  locked,
  refuse,
  readiness,
  report,
  reviewFinished,
  updateChange,
  type MergeOrder,
  type Snapshot,
} from "../domain/changes.ts";
import { databaseNow, newId, ShiftError, write, type Hub, type Write } from "../domain/core.ts";
import { intakeEffects } from "../domain/intake.ts";
import { CHECKING } from "../domain/merge.ts";
import { branchRuns, repairFinished, watched } from "../domain/repairs.ts";
import type { Effects } from "../worker/outbox.ts";
import { codeHost, pauseHost } from "./credentials.ts";
import { deleteCheckpoints } from "./git.ts";
import { HostError, quoted } from "./http.ts";
import { due, looked } from "./looked.ts";
import type { Glance } from "./port.ts";
import { snapshot } from "./snapshot.ts";

/** CI reports in bursts. */
const BURST_MS = 20_000;
const safe = (error: unknown) =>
  error instanceof ShiftError
    ? error
    : new ShiftError("unavailable", "Code host sync failed. Check the connection and retry.");

// Serialize polling, webhook and outbox workers without holding a transaction during HTTP.
// Every result is fenced again after I/O, including an old worker waking after lease expiry.
export async function syncChange(
  hub: Hub,
  org: string,
  id: string,
  order?: MergeOrder,
): Promise<false | void> {
  const lease = newId("host");
  const mine = and(
    eq(change.organizationId, org),
    eq(change.jobId, id),
    eq(change.hostLease, lease),
  );
  const ctx = await write(hub, org, async (w) => {
    const ctx = await locked(w, id);
    const { p, c } = ctx;
    if (
      !p.connectionId ||
      !c.headSha ||
      !changeMachine.allows(c.state, "merged") ||
      // Taken back before there was a pull request: it would be an empty one.
      (!c.number && !c.files.length)
    )
      return;
    if (order && c.mergeIntent !== order.intent) return;
    const rows = await w.tx
      .update(change)
      .set({ hostLease: lease, hostLeaseUntil: sql`clock_timestamp()+interval '100 seconds'` })
      .where(
        and(
          eq(change.organizationId, org),
          eq(change.jobId, id),
          or(isNull(change.hostLeaseUntil), lt(change.hostLeaseUntil, sql`clock_timestamp()`)),
        ),
      )
      .returning({ id: change.jobId });
    if (!rows.length) {
      if (order && !c.hostLease)
        throw new HostError(429, (+c.hostLeaseUntil! - +(await databaseNow(w.tx))) / 1000);
      if (order) throw new ShiftError("conflict", "Refresh in progress. Retry the merge.");
      return;
    }
    return ctx;
  });
  if (!ctx) return false;
  const { p, j, c } = ctx;
  let pause = 0;
  try {
    let number = c.number;
    if (!number) {
      const host = await codeHost(hub, p, "publish");
      // Quote agent output, including any GitLab quick actions, as data.
      const title = j.title.replace(/[\r\n]+/g, " ");
      const summary = quoted(j.summary || "No verification reported.");
      const body = [
        "### Summary and verification",
        summary,
        "[View job and commands](" + hub.config.SHIFT_URL + "/jobs/" + id + ")",
      ].join("\n\n");
      number = await host.findOrCreate(j.branch, j.baseBranch, title, body, c.headSha!, !!c.url);
      // Keep the receipt even when the subsequent checks or review API is unavailable.
      const numberFound = number;
      await write(hub, org, async (w) => {
        const current = await locked(w, id);
        if (current.c.hostLease === lease && !current.c.number)
          await updateChange(w, id, { number: numberFound });
      });
    }
    const host = await codeHost(hub, p, order ? "merge" : "observe");
    const save = (data: Snapshot, merge?: MergeOrder) =>
      write(hub, org, async (w) => {
        // Removing a member locks them first and their jobs then. So does this.
        const who = merge && c.mergeRequestedBy?.userId;
        if (who) await loadPerson(w.tx, org, who, true);
        const current = await locked(w, id);
        if (
          current.c.hostLease !== lease ||
          current.c.headSha !== c.headSha ||
          current.j.generation !== j.generation ||
          current.p.connectionId !== p.connectionId
        ) {
          // Nobody else carries this order, so it must not end as if it had been obeyed.
          if (merge && current.c.mergeIntent === merge.intent)
            throw new ShiftError("conflict", "The change moved during the merge. Retry it.");
          return false;
        }
        if (!merge && current.c.mergeIntent && data.pull.state === "open") {
          const [failed] = await w.tx
            .select({ id: outbox.id })
            .from(outbox)
            .where(
              and(
                eq(outbox.organizationId, org),
                eq(outbox.key, current.c.mergeIntent),
                inArray(outbox.state, ["failed", "dismissed"]),
              ),
            );
          if (failed) {
            await refuse(w, current.c, "The merge could not be confirmed. Refresh and retry.");
            return false;
          }
        }
        if (merge && current.c.hostLeaseUntil! <= (await databaseNow(w.tx)))
          throw new ShiftError("conflict", "Refresh expired. Retry the merge.");
        return applyObservation(w, current, data, merge);
      });
    const data = await snapshot(host, ctx, number);
    if (c.queuedHeadSha && data.pull.state === "open" && host.inQueue)
      data.dequeued = !(await host.inQueue());
    const permitted = await save(data, order);
    if (data.pull.state !== "open") return;
    const status = await write(hub, org, async (w) => {
      const current = await locked(w, id);
      if (
        current.c.hostLease !== lease ||
        current.c.headSha !== data.pull.headSha ||
        !current.c.observedAt ||
        current.c.hostLeaseUntil! <= (await databaseNow(w.tx))
      )
        return null;
      if (current.c.pull) await report(w, current);
      const gate = await readiness(w, current);
      return !gate.blockers.length;
    });
    if (status === null) throw new ShiftError("conflict", "Refresh expired. Retry the change.");
    // On a pull request of people it would block their merge.
    if (!c.pull) await host.status(data.pull.headSha, status, hub.config.SHIFT_URL + "/jobs/" + id);
    if (!permitted || !order) return;
    // Publishing the status was another network hop. Fence the intent and authority once more.
    if (!(await save(data, order))) return;
    let result;
    try {
      result = await host.merge(number, order.headSha, p.policy.mergeMethod);
    } catch (error) {
      if (error instanceof HostError && [405, 409, 422].includes(error.status)) {
        const fresh = await snapshot(host, ctx, number);
        if (!(await save(fresh, order))) return;
      }
      throw error;
    }
    if (result === "queued") {
      await write(hub, org, async (w) => {
        const current = await locked(w, id);
        if (current.c.hostLease === lease && current.c.mergeIntent === order.intent)
          await updateChange(w, id, {
            queuedHeadSha: order.headSha,
            problem: "Waiting in the host merge queue.",
          });
      });
      return;
    }
    const receipt = await host.read(number, j.branch, c.pull ? null : j.baseBranch);
    if (receipt.state !== "merged") throw new HostError(405);
    await save({ pull: receipt, proof: [], files: [], diff: null });
    // What it was made to mend is asked for now, not with the next round.
    if (watched(p))
      await write(hub, org, (w) => w.enqueue("issue.poll", "merged:" + id, { projectId: p.id }));
  } catch (error) {
    const failure = safe(error);
    if (error instanceof HostError) pause = error.retryAfter;
    if (pause) await pauseHost(hub, org, p.connectionId!, error);
    const retry =
      !(
        error instanceof HostError &&
        (order ? [401, 403, 404] : [401, 403, 404, 405, 409, 422]).includes(error.status)
      ) && failure.kind !== "invalid";
    await write(hub, org, async (w) => {
      const { c: current } = await locked(w, id);
      if (current.hostLease !== lease || current.headSha !== c.headSha) return;
      if (order && current.mergeIntent === order.intent && (!retry || failure.kind === "conflict"))
        await refuse(w, current, failure.message);
      // It moved while we looked. The next look, in seconds, tells.
      else if (failure.kind !== "conflict" && current.problem !== failure.message)
        await updateChange(w, id, { problem: failure.message });
    });
    if (retry) throw failure;
  } finally {
    await write(hub, org, async (w) => {
      // While the host asks us to stay away, the change keeps its turn, held by nobody.
      const hostLeaseUntil = pause ? sql`clock_timestamp()+make_interval(secs => ${pause})` : null;
      await w.tx.update(change).set({ hostLease: null, hostLeaseUntil }).where(mine);
    });
  }
}

/** Changes a host is asked about. */
const stillOpen = (org: string, projectId: string) =>
  and(
    eq(change.organizationId, org),
    eq(change.projectId, projectId),
    inArray(change.state, [...changeMachine.steps.merged.from]),
    // A closed pull may be reopened, but is not asked about forever.
    or(ne(change.state, "closed"), gt(change.updatedAt, sql`now()-interval '30 days'`)),
  );
/** One waiting refresh reads the truth for every delivery that came before it. */
async function waitingFor(w: Write) {
  const rows = await w.tx
    .select({ payload: outbox.payload })
    .from(outbox)
    .where(
      and(
        eq(outbox.organizationId, w.organizationId),
        eq(outbox.state, "queued"),
        inArray(outbox.kind, ["issue.poll", "change.refresh"]),
      ),
    );
  return new Set(rows.map(({ payload }) => payload.jobId ?? payload.projectId));
}
const refreshLater = (
  w: Write,
  row: { id: string; observedAt: Date | null },
  round: string,
  mark?: string,
) =>
  w.enqueue(
    "change.refresh",
    "poll:" + row.id + ":" + round,
    { jobId: row.id, ...(mark && { mark }) },
    // CI reports in bursts, and one refresh costs several of the host's limited requests.
    new Date(Math.max(Date.now(), (row.observedAt?.getTime() ?? 0) + 20000)),
  );
/** Asks once about all open changes of a project, and has those looked at in which something changed. */
async function glanceAt(hub: Hub, org: string, projectId: string, round: string) {
  const rows = await hub.db
    .select({
      id: change.jobId,
      number: change.number,
      observedAt: change.observedAt,
      theirs: sql<boolean>`${change.pull} is not null`,
      // The list does not show how these go on.
      open: sql<boolean>`${change.mergeIntent} is not null or ${change.queuedHeadSha} is not null
        or ${change.mergeIssue} is not distinct from ${CHECKING}`,
      state: sql<string>`concat_ws(' ', ${job.state}, ${job.generation}, ${project.policyVersion}, ${project.pausedAt})`,
      p: project,
    })
    .from(change)
    .innerJoin(job, and(eq(job.organizationId, org), eq(job.id, change.jobId)))
    .innerJoin(project, and(eq(project.organizationId, org), eq(project.id, change.projectId)))
    .where(and(stillOpen(org, projectId), eq(job.authority, "shift")));
  const [first] = rows;
  if (!first?.p.connectionId) return;
  const list = new Map<number, Glance>();
  try {
    const host = await codeHost(hub, first.p, "observe");
    const numbers = rows.flatMap((r) => r.number ?? []);
    for (const g of await host.glance({ numbers })) list.set(g.number, g);
  } catch (error) {
    if (error instanceof HostError && error.retryAfter) {
      await pauseHost(hub, org, first.p.connectionId, error);
      throw error;
    }
    // A host that does not answer this is asked about each.
  }
  await write(hub, org, async (w) => {
    const waiting = await waitingFor(w);
    for (const row of rows) {
      if (waiting.has(row.id)) continue;
      const g = row.number && list.get(row.number);
      const mark = g ? [row.state, g.mark, !row.theirs && g.base].join(" ") : undefined;
      if (!mark || !row.observedAt || row.open || due(row.id, mark) !== null)
        await refreshLater(w, row, round, mark);
    }
  });
}

export async function pollHosts(
  hub: Hub,
  scope?: { org: string; connectionId: string; delivery: string; hint?: Record<string, unknown> },
) {
  const orgs = scope
    ? [{ id: scope.org }]
    : await hub.db.select({ id: organization.id }).from(organization);
  for (const { id: org } of orgs)
    await write(hub, org, async (w) => {
      const hint = scope?.hint;
      if (!scope)
        await w.tx
          .delete(outbox)
          .where(
            and(
              eq(outbox.organizationId, org),
              inArray(outbox.kind, ["host.poll", "issue.poll", "change.glance", "change.refresh"]),
              inArray(outbox.state, ["done", "failed"]),
              lt(outbox.createdAt, sql`now()-interval '1 day'`),
            ),
          );
      const bucket = scope?.delivery ?? Math.floor((await databaseNow(w.tx)).getTime() / 120000);
      const targets = await w.tx
        .select()
        .from(project)
        .where(
          and(
            eq(project.organizationId, org),
            typeof hint?.repo === "string" ? eq(project.repository, hint.repo) : undefined,
            isNull(project.archivedAt),
            scope ? eq(project.connectionId, scope.connectionId) : isNotNull(project.connectionId),
          ),
        );
      const waiting = await waitingFor(w);
      const heard = new Set(
        (
          await w.tx
            .selectDistinct({ id: webhookDelivery.connectionId })
            .from(webhookDelivery)
            .where(
              and(
                eq(webhookDelivery.organizationId, org),
                gt(webhookDelivery.receivedAt, sql`now()-interval '1 day'`),
              ),
            )
        ).map(({ id }) => id),
      );
      for (const p of targets) {
        // A host that calls us is asked now and then, for what a lost call would hide.
        const quiet =
          !scope &&
          heard.has(p.connectionId!) &&
          !branchRuns(p).some((run) => run.state === "rerunning");
        const round = quiet ? "quarter" + Math.floor(Number(bucket) / 8) : bucket;
        const pipeline =
          watched(p) &&
          !p.pausedAt &&
          !hint?.number &&
          !hint?.issues &&
          (!hint?.branch || hint.branch === p.defaultBranch);
        if (
          !waiting.has(p.id) &&
          !p.lictoryConnectionId &&
          (pipeline ||
            ((!hint?.number || hint.labeled) &&
              !hint?.head &&
              !hint?.branch &&
              ((p.policy.intake.enabled && p.policy.intake.labels.length) ||
                p.policy.repairLabel ||
                (
                  await w.tx
                    .select({ id: job.id })
                    .from(job)
                    .where(
                      and(
                        eq(job.organizationId, org),
                        eq(job.projectId, p.id),
                        inArray(job.sourceKind, ["issue", "pull"]),
                        isNull(job.endedAt),
                      ),
                    )
                    .limit(1)
                ).length)))
        )
          await w.enqueue("issue.poll", "issues:" + p.id + ":" + round, { projectId: p.id });
        if (hint?.issues) continue;
        const rows = await w.tx
          .select({ id: change.jobId, observedAt: change.observedAt })
          .from(change)
          .innerJoin(
            job,
            and(eq(job.organizationId, org), eq(job.id, change.jobId), eq(job.authority, "shift")),
          )
          .where(
            and(
              stillOpen(org, p.id),
              typeof hint?.number === "number" ? eq(change.number, hint.number) : undefined,
              typeof hint?.head === "string" ? eq(change.headSha, hint.head) : undefined,
              typeof hint?.branch === "string"
                ? or(eq(change.branch, hint.branch), eq(job.baseBranch, hint.branch))
                : undefined,
            ),
          );
        if (!scope) {
          if (rows.length)
            await w.enqueue("change.glance", "glance:" + p.id + ":" + round, {
              projectId: p.id,
              round: String(round),
            });
          continue;
        }
        for (const row of rows) if (!waiting.has(row.id)) await refreshLater(w, row, String(round));
        // It may be about a labelled pull request that had nothing to repair so far.
        if (hint && p.policy.repairLabel && !p.pausedAt && !rows.length && !waiting.has(p.id))
          await w.enqueue(
            "issue.poll",
            "issues:" + p.id + ":" + round,
            { projectId: p.id },
            new Date(Date.now() + (hint.labeled ? 0 : BURST_MS)),
          );
      }
    });
}
export async function collectCheckpoints(hub: Hub) {
  for (const { id: org } of await hub.db.select({ id: organization.id }).from(organization))
    await write(hub, org, async (w) => {
      const rows = await w.tx
        .select({ id: job.id, generation: job.generation })
        .from(job)
        .where(
          and(
            eq(job.organizationId, org),
            eq(job.authority, "shift"),
            isNotNull(job.checkpointRef),
            lt(job.endedAt, sql`now()-interval '7 days'`),
          ),
        );
      for (const row of rows)
        await w.enqueue("checkpoint.delete", "cleanup:" + row.id + ":" + row.generation, {
          jobId: row.id,
          generation: row.generation,
        });
    });
}
const refresh = (hub: Hub, e: Parameters<Effects[string]>[1]) =>
  syncChange(hub, e.organizationId, String(e.payload.jobId));
export const hostEffects: Effects = {
  ...intakeEffects,
  "host.poll": (hub, e) =>
    pollHosts(hub, {
      org: e.organizationId,
      connectionId: String(e.payload.connectionId),
      delivery: e.id,
      hint: e.payload,
    }),
  "change.publish": async (hub, e) => void (await refresh(hub, e)),
  "change.refresh": async (hub, e) => {
    if ((await refresh(hub, e)) !== false && e.payload.mark)
      looked(String(e.payload.jobId), String(e.payload.mark));
  },
  "change.glance": (hub, e) =>
    glanceAt(hub, e.organizationId, String(e.payload.projectId), String(e.payload.round)),
  "change.merge": async (hub, e) =>
    void (await syncChange(hub, e.organizationId, String(e.payload.jobId), {
      intent: e.key,
      version: Number(e.payload.version),
      headSha: String(e.payload.headSha),
    })),
  "job.finished": async (hub, e) => {
    const [row] = await hub.db
      .select()
      .from(job)
      .where(and(eq(job.organizationId, e.organizationId), eq(job.id, String(e.payload.jobId))));
    if (row?.sourceKind === "review")
      await write(hub, e.organizationId, (w) => reviewFinished(w, row));
    else if (row?.sourceKind === "pipeline") {
      await repairFinished(hub, e.organizationId, row.id);
      if (row.followUps) await refresh(hub, e);
    } else if (row?.followUps || row?.sourceKind === "pull") await refresh(hub, e);
  },
  "checkpoint.delete": async (hub, e) => {
    const where = and(
      eq(job.organizationId, e.organizationId),
      eq(job.id, String(e.payload.jobId)),
      eq(job.generation, Number(e.payload.generation)),
      lt(job.endedAt, sql`now()-interval '7 days'`),
    );
    const [row] = await hub.db
      .select({ p: project, j: job })
      .from(job)
      .innerJoin(
        project,
        and(eq(project.id, job.projectId), eq(project.organizationId, e.organizationId)),
      )
      .where(where);
    if (!row?.p.connectionId || row.j.authority !== "shift") return;
    await deleteCheckpoints(hub, row.p, row.j.id, row.j.generation);
    await write(hub, e.organizationId, async (w) => {
      await w.tx.update(job).set({ checkpointRef: null, checkpointSha: null }).where(where);
    });
  },
};
