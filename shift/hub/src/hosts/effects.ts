import { changeMachine } from "@lictory/shift-contracts";
import { and, eq, gt, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import { organization } from "../db/auth-schema.ts";
import { change, job, outbox, project, webhookDelivery } from "../db/schema.ts";
import {
  applyObservation,
  locked,
  refuse,
  readiness,
  reviewFinished,
  updateChange,
  type Context,
  type MergeOrder,
  type Snapshot,
} from "../domain/changes.ts";
import { databaseNow, newId, ShiftError, write, type Hub } from "../domain/core.ts";
import { intakeEffects } from "../domain/intake.ts";
import type { Effects } from "../worker/outbox.ts";
import { codeHost, pauseHost } from "./credentials.ts";
import { deleteCheckpoints } from "./git.ts";
import { HostError } from "./http.ts";
import type { Host } from "./port.ts";

async function snapshot(host: Host, { p, j, c }: Context, number: number): Promise<Snapshot> {
  const read = () => host.read(number, j.branch, j.baseBranch);
  const pull = await read();
  if (pull.state !== "open") return { pull, proof: [], files: [], diff: null };
  const { headSha } = pull;
  // Right after a push a host still shows the commit before, with its checks.
  if (headSha !== c.headSha && (await host.head(j.branch)) !== headSha)
    throw new ShiftError("conflict", "The code host is still taking in the last push.");
  const [comparison, checks] = await Promise.all([
    host.compare(number, headSha, !!p.policy.reviewAgentId),
    host.checks(headSha),
  ]);
  const reviews = await host.reviews(number, headSha);
  const latest = await read();
  if (latest.headSha !== headSha || latest.state !== pull.state || latest.baseSha !== pull.baseSha)
    throw new ShiftError("conflict", "The pull request changed during refresh. Check it again.");
  return { pull: latest, proof: [...checks, ...reviews], ...comparison };
}
const safe = (error: unknown) =>
  error instanceof ShiftError
    ? error
    : new ShiftError("unavailable", "Code host sync failed. Check the connection and retry.");

// Serialize polling, webhook and outbox workers without holding a transaction during HTTP.
// Every result is fenced again after I/O, including an old worker waking after lease expiry.
export async function syncChange(hub: Hub, org: string, id: string, order?: MergeOrder) {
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
  if (!ctx) return;
  const { p, j, c } = ctx;
  let pause = 0;
  try {
    let number = c.number;
    if (!number) {
      const host = await codeHost(hub, p, "publish");
      // Quote agent output, including any GitLab quick actions, as data.
      const title = j.title.replace(/[\r\n]+/g, " ");
      const summary = (j.summary || "No verification reported.").replace(/^/gm, "> ");
      const body = [
        "## " + title,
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
                eq(outbox.state, "failed"),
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
      const gate = await readiness(w, current);
      return !gate.blockers.length;
    });
    if (status === null) throw new ShiftError("conflict", "Refresh expired. Retry the change.");
    await host.status(data.pull.headSha, status, hub.config.SHIFT_URL + "/jobs/" + id);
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
    const receipt = await host.read(number, j.branch, j.baseBranch);
    if (receipt.state !== "merged") throw new HostError(405);
    await save({ pull: receipt, proof: [], files: [], diff: null });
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
      else if (failure.kind !== "conflict") await updateChange(w, id, { problem: failure.message });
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
              inArray(outbox.kind, ["host.poll", "issue.poll", "change.refresh"]),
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
      // One waiting refresh reads the truth for every delivery that came before it.
      const waiting = new Set(
        (
          await w.tx
            .select({ payload: outbox.payload })
            .from(outbox)
            .where(
              and(
                eq(outbox.organizationId, org),
                eq(outbox.state, "queued"),
                inArray(outbox.kind, ["issue.poll", "change.refresh"]),
              ),
            )
        ).map(({ payload }) => payload.jobId ?? payload.projectId),
      );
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
        const quiet = !scope && heard.has(p.connectionId!);
        const round = quiet ? "quarter" + Math.floor(Number(bucket) / 8) : bucket;
        const pipeline =
          p.policy.repairDefaultBranch &&
          !p.pausedAt &&
          !hint?.number &&
          !hint?.issues &&
          (!hint?.branch || hint.branch === p.defaultBranch);
        if (
          !waiting.has(p.id) &&
          !p.lictoryConnectionId &&
          (pipeline ||
            (!hint?.number &&
              !hint?.head &&
              !hint?.branch &&
              ((p.policy.intake.enabled && p.policy.intake.labels.length) ||
                (
                  await w.tx
                    .select({ id: job.id })
                    .from(job)
                    .where(
                      and(
                        eq(job.organizationId, org),
                        eq(job.projectId, p.id),
                        eq(job.sourceKind, "issue"),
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
              eq(change.organizationId, org),
              eq(change.projectId, p.id),
              typeof hint?.number === "number" ? eq(change.number, hint.number) : undefined,
              typeof hint?.head === "string" ? eq(change.headSha, hint.head) : undefined,
              typeof hint?.branch === "string"
                ? or(eq(change.branch, hint.branch), eq(job.baseBranch, hint.branch))
                : undefined,
              inArray(change.state, [...changeMachine.steps.merged.from]),
              // A closed pull may be reopened, but is not asked about forever.
              or(ne(change.state, "closed"), gt(change.updatedAt, sql`now()-interval '30 days'`)),
            ),
          );
        for (const row of rows)
          if (!waiting.has(row.id))
            await w.enqueue(
              "change.refresh",
              "poll:" + row.id + ":" + round,
              { jobId: row.id },
              // CI reports in bursts, and one refresh costs several of the host's limited requests.
              new Date(Math.max(Date.now(), (row.observedAt?.getTime() ?? 0) + 20000)),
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
const refresh: Effects[string] = (hub, e) =>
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
  "change.publish": refresh,
  "change.refresh": refresh,
  "change.merge": (hub, e) =>
    syncChange(hub, e.organizationId, String(e.payload.jobId), {
      intent: e.key,
      version: Number(e.payload.version),
      headSha: String(e.payload.headSha),
    }),
  "job.finished": async (hub, e) => {
    const [row] = await hub.db
      .select()
      .from(job)
      .where(and(eq(job.organizationId, e.organizationId), eq(job.id, String(e.payload.jobId))));
    if (row?.sourceKind === "review")
      await write(hub, e.organizationId, (w) => reviewFinished(w, row));
    else if (row?.followUps) await refresh(hub, e);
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
