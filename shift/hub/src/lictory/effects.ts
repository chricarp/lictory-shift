import { jobMachine } from "@lictory/shift-contracts";
import { and, eq, gt, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import type { z } from "zod";
import { organization } from "../db/auth-schema.ts";
import {
  connection,
  lictorySession as session,
  project,
  job,
  change,
  profile,
} from "../db/schema.ts";
import { databaseNow, newId, ShiftError, write, type Hub, type Write } from "../domain/core.ts";
import { cancelLocked, lockJob, type JobRow } from "../domain/jobs.ts";
import { readSecret } from "../domain/secrets.ts";
import type { Effects } from "../worker/outbox.ts";
import { address, configOf, disable, runnerActor, scope, type Link } from "./connections.ts";
import { dispatch } from "./dispatch.ts";
import { applyInputs, batch } from "./events.ts";
import { fleet, legacyHarnesses } from "./fleet.ts";
import * as wire from "./protocol.ts";
import {
  active,
  closeSession,
  readAssignment,
  remember,
  same,
  storeGit,
  type Session,
} from "./sessions.ts";

const expired = "Lictory no longer holds this session for Shift. Retry in Lictory.";
const revoked = "Lictory revoked the runner. Reconnect with a new token.";
const unavailable = "Cannot reach Lictory. Check its address and runner access. Shift will retry.";
class Superseded extends Error {}
const deadline = sql`clock_timestamp()+interval '20 seconds'`;

// Every network call is shorter than the worker lease. Every result commits
// under that same fence. A process resuming after takeover can do neither.
function bridge(hub: Hub, link: Link, credential: string) {
  const { organizationId: org, id } = link;
  const mine = and(
    scope(org, id),
    eq(connection.runnerOwner, link.runnerOwner!),
    gt(connection.runnerUntil, sql`clock_timestamp()`),
  );
  async function save<T>(fn: (w: Write, latest: Link) => Promise<T>) {
    return write(hub, org, async (w) => {
      const [latest] = await w.tx.select().from(connection).where(mine).for("update");
      if (!latest) throw new Superseded();
      return fn(w, latest);
    });
  }
  async function send<T>(path: string, data: unknown, schema: z.ZodType<T>) {
    await save(async (w) => {
      await w.tx.update(connection).set({ runnerUntil: deadline }).where(mine);
    });
    return wire.post(configOf(link).url, credential, path, data, schema);
  }
  return { hub, link, save, send };
}
type Bridge = ReturnType<typeof bridge>;

async function cycle(b: Bridge) {
  const { hub, link, save, send } = b;
  const { organizationId: org, id } = link;
  const now = await databaseNow(hub.db);
  const rows = await hub.db.select().from(session).where(active(org, id));
  const held: { s: Session; a: wire.Assignment }[] = [];
  for (const s of rows) {
    if (s.expiresAt <= now) {
      // Fence first. If Lictory still recognizes this token, flush the log
      // and report the failure instead of silently abandoning the session.
      await save(async (w) => {
        if (s.jobId) {
          const row = await lockJob(w.tx, org, s.jobId);
          if (jobMachine.allows(row.state, "cancel"))
            await cancelLocked(w, row, runnerActor(id), expired);
        } else {
          s.failure = expired;
          await w.tx.update(session).set({ failure: expired }).where(same(s));
        }
      });
    }
    held.push({ s, a: await readAssignment(hub, s) });
  }
  let slots = await fleet(hub, hub.db, org, configOf(link).acceptedHarnesses);
  const beat = () =>
    send(
      "/heartbeat",
      {
        ...slots.report(held.length),
        sessions: held.map(({ a }) => ({ sessionId: a.sessionId, leaseToken: a.leaseToken })),
      },
      wire.beat,
    );
  const heartbeat = await beat().catch(async (error) => {
    // A downgraded server may reject a previously negotiated harness.
    if (!(
      error instanceof wire.RunnerError &&
      error.kind === "invalid" &&
      slots.report(held.length).harnesses.some((h) => !legacyHarnesses.includes(h.id))
    ))
      throw error;
    slots = await fleet(hub, hub.db, org);
    return beat();
  });
  const features = heartbeat.capabilities ?? {};
  const report = slots.report(held.length);
  const live = await save(async (w, latest) => {
    const remaining = [];
    for (const entry of held) {
      const { s } = entry;
      const reply = heartbeat.leases.find((l) => l.sessionId === s.sessionId);
      const ttl = reply?.leaseExpiresAt
        ? Date.parse(reply.leaseExpiresAt) - Date.parse(heartbeat.serverTime)
        : 0;
      if (!reply?.held || ttl <= 5000) {
        await closeSession(w, s, expired);
        continue;
      }
      const expiresAt = new Date(now.getTime() + Math.min(80000, ttl - 5000));
      await w.tx.update(session).set({ expiresAt }).where(same(s));
      remaining.push(entry);
    }
    const config = {
      ...configOf(latest),
      pollMs: Math.max(1500, remaining.length * 125),
      lastSeenAt: now.toISOString(),
      freeSlots: slots.freeSlots,
      acceptedHarnesses: features.harnesses,
      harnesses: report.harnesses.map((h) => h.id),
    };
    await w.tx.update(connection).set({ config, problem: null }).where(scope(org, id));
    if (latest.problem || !configOf(latest).lastSeenAt) await w.notify("settings", id);
    return remaining;
  });
  // Bound requests per cycle and isolate a bad session from other leases.
  const outcomes = await Promise.allSettled(live.map(({ s, a }) => sync(b, s, a, features)));
  const errors = outcomes.filter((x) => x.status === "rejected").map((x) => x.reason);
  if (errors.length)
    throw errors.find((e) => e instanceof wire.RunnerError && e.kind === "revoked") ?? errors[0];
  if (!slots.freeSlots || held.length >= 64 || live.some(({ s }) => !s.jobId)) return;
  const a = await send("/claim", { wait: 0 }, wire.assignment.nullable());
  if (!a) return;
  if (a.organizationId !== configOf(link).organizationId) throw new wire.RunnerError("revoked");
  const ttl = Date.parse(a.leaseExpiresAt) - Date.parse(heartbeat.serverTime);
  if (ttl <= 5000) return;
  const s = await save((w) =>
    remember(hub, w, id, a, new Date(now.getTime() + Math.min(80000, ttl - 5000))),
  );
  if (s) await sync(b, s, a, features);
}

function usage(row: JobRow, model: string | null) {
  if (!row.inputTokens && !row.outputTokens) return undefined;
  return {
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    // Lictory shows no turns for 0. The gateway counts calls, which are not turns.
    turns: 0,
    ...(model && { model }),
    ...(row.costMicroUsd !== null &&
      row.costMicroUsd <= 1e12 && { costUsd: row.costMicroUsd / 1e6 }),
  };
}

async function sync(b: Bridge, s: Session, a: wire.Assignment, features: wire.Features) {
  const { hub, save, send } = b;
  const org = s.organizationId;
  const call = <T>(path: string, schema: z.ZodType<T>, data: Record<string, unknown> = {}) =>
    send(`/sessions/${s.sessionId}/${path}`, { leaseToken: a.leaseToken, ...data }, schema);
  async function complete(data: Record<string, unknown>) {
    try {
      await call("complete", wire.complete, data);
    } catch (error) {
      if (
        !features.completionReceipt ||
        !(error instanceof wire.RunnerError && error.kind === "unavailable")
      )
        throw error;
      await call("complete", wire.complete, data);
    }
  }
  try {
    if (!s.jobId && !s.failure) {
      try {
        const { repository } = await call("workspace", wire.workspace);
        await call("start", wire.started);
        await save((w, latest) => dispatch(hub, w, latest, s, a, repository));
        return;
      } catch (error) {
        if (!(
          error instanceof ShiftError ||
          (error instanceof wire.RunnerError && error.kind === "invalid")
        ))
          throw error;
        const failure =
          error instanceof ShiftError
            ? error.message
            : "Check the repository and agent permissions in Lictory and retry.";
        await save(async (w) => {
          await w.tx.update(session).set({ failure }).where(same(s));
        });
        s.failure = failure;
      }
    }
    if (!s.jobId) {
      await complete({ outcome: "failed", error: s.failure, lastSeq: 0 });
      await save((w) => closeSession(w, s));
      return;
    }
    const inputs = await call("inputs", wire.inbox, { after: s.inputCursor, wait: 0 });
    if (inputs.inputs.length) await save((w) => applyInputs(w, s, inputs.inputs));
    const [found] = await hub.db
      .select({ row: job, head: change.headSha, model: profile.model, cloneUrl: project.cloneUrl })
      .from(job)
      .innerJoin(change, and(eq(change.jobId, job.id), eq(change.organizationId, org)))
      .innerJoin(profile, and(eq(profile.id, job.profileId), eq(profile.organizationId, org)))
      .innerJoin(project, and(eq(project.id, job.projectId), eq(project.organizationId, org)))
      .where(and(eq(job.organizationId, org), eq(job.id, s.jobId)));
    if (!found) throw new wire.RunnerError("lease_lost");
    const { row, model, head, cloneUrl } = found;
    const final = !jobMachine.allows(row.state, "cancel");
    if (!final && s.gitExpiresAt && s.gitExpiresAt.getTime() < Date.now() + 60_000) {
      try {
        const { repository } = await call("workspace", wire.workspace);
        if (
          !repository ||
          address(repository.url) !== address(cloneUrl) ||
          !repository.url.startsWith("https://") ||
          repository.branch !== row.branch
        )
          throw new wire.RunnerError("invalid");
        await save((w) => storeGit(hub, w, s, repository));
      } catch (error) {
        if (!(
          error instanceof ShiftError ||
          (error instanceof wire.RunnerError && error.kind === "invalid")
        ))
          throw error;
        await save(async (w) => {
          const latest = await lockJob(w.tx, org, row.id);
          if (jobMachine.allows(latest.state, "cancel"))
            await cancelLocked(
              w,
              latest,
              runnerActor(s.connectionId),
              "Git access changed. Check the Lictory repository and retry.",
            );
        });
        return;
      }
    }
    // A dead pool, paused project or budget hold must not renew an upstream claim forever.
    if (
      !final &&
      !jobMachine.allows(row.state, "requeue") &&
      Date.now() - row.updatedAt.getTime() > 90_000
    ) {
      await save(async (w) => {
        const latest = await lockJob(w.tx, org, row.id);
        if (
          jobMachine.allows(latest.state, "cancel") &&
          !jobMachine.allows(latest.state, "requeue")
        )
          await cancelLocked(
            w,
            latest,
            runnerActor(s.connectionId),
            latest.reason ?? "No node could start the job. Check the pool and retry.",
          );
      });
      return;
    }
    const events = await batch(hub.db, s, row, features.requestClosed);
    let acked = s.acked;
    if (events.length) {
      const url = new URL(hub.config.SHIFT_URL);
      const jobUrl = url.origin + "/jobs/" + row.id;
      const link =
        features.jobUrl &&
        jobUrl.length <= 2048 &&
        (url.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
      const response = await call("events", wire.acknowledged, {
        ...(link && { jobUrl }),
        events,
        usage: usage(row, model),
      });
      if (response.acked > row.lastEventSeq - s.eventBase) throw new wire.RunnerError("invalid");
      acked = response.acked;
      await save(async (w) => {
        await w.tx.update(session).set({ acked }).where(same(s));
      });
    }
    if (!final || acked !== row.lastEventSeq - s.eventBase || inputs.inputs.length === 100) return;
    const success = jobMachine.allows(row.state, "followUp");
    const receipt =
      success && head && !features.headSha ? "\n\nPushed " + row.branch + " at " + head : "";
    await complete({
      outcome: success ? "completed" : "failed",
      ...(success && head && { branch: row.branch, ...(features.headSha && { headSha: head }) }),
      summary: (row.summary ?? "").slice(0, 12000 - receipt.length) + receipt,
      ...(!success && {
        error: (row.error ?? row.reason ?? "Stopped in Shift. Retry in Lictory.").slice(0, 4000),
      }),
      lastSeq: acked,
      usage: usage(row, model),
    });
    await save((w) => closeSession(w, s));
  } catch (e) {
    if (e instanceof wire.RunnerError && e.kind === "lease_lost")
      return save((w) => closeSession(w, s, expired));
    if (
      e instanceof wire.RunnerError &&
      e.kind === "sequence_gap" &&
      e.acked !== undefined &&
      e.acked <= s.acked
    )
      return save(async (w) => {
        await w.tx.update(session).set({ acked: e.acked }).where(same(s));
      });
    throw e;
  }
}

export async function runConnection(hub: Hub, org: string, id: string, scheduled = false) {
  const owner = newId("worker");
  const [link] = await write(hub, org, (w) =>
    w.tx
      .update(connection)
      .set({ runnerOwner: owner, runnerUntil: deadline })
      .where(
        and(
          scope(org, id),
          isNotNull(connection.secretId),
          // v1 allows 20 requests/s. Even with many workers, leave room for
          // claims and completions in addition to inputs and event batches.
          scheduled
            ? sql`coalesce((${connection.config}->>'lastSeenAt')::timestamptz + coalesce((${connection.config}->>'pollMs')::int,0) * interval '1 millisecond', '-infinity') <= clock_timestamp()`
            : undefined,
          or(isNull(connection.runnerUntil), lte(connection.runnerUntil, sql`clock_timestamp()`)),
        ),
      )
      .returning(),
  );
  if (!link) return;
  try {
    const credential = await readSecret(hub.db, hub.config, org, "lictory:" + id, link.secretId!);
    await cycle(bridge(hub, link, credential));
  } catch (e) {
    if (e instanceof Superseded) return;
    await write(hub, org, async (w) => {
      const mine = and(scope(org, id), eq(connection.runnerOwner, owner));
      const [latest] = await w.tx.select().from(connection).where(mine).for("update");
      if (!latest) return;
      if (e instanceof wire.RunnerError && e.kind === "revoked")
        return disable(w, latest, runnerActor(id), revoked);
      await w.tx.update(connection).set({ problem: unavailable }).where(mine);
      if (!latest.problem) await w.notify("settings", id);
    });
  } finally {
    await write(hub, org, async (w) => {
      await w.tx
        .update(connection)
        .set({ runnerOwner: null, runnerUntil: null })
        .where(and(scope(org, id), eq(connection.runnerOwner, owner)));
    });
  }
}

export async function runLictory(hub: Hub) {
  const links = await hub.db
    .select({ id: connection.id, org: organization.id })
    .from(organization)
    .innerJoin(connection, eq(connection.organizationId, organization.id))
    .where(and(eq(connection.kind, "lictory"), isNotNull(connection.secretId)));
  await Promise.all(links.map((l) => runConnection(hub, l.org, l.id, true)));
}

// Effects accelerate the same durable cursor as the periodic worker. If a
// worker is already delivering, its next poll also covers the new entries.
const deliver: Effects[string] = async (hub, { organizationId: org, payload }) => {
  const [row] = await hub.db
    .select({ id: session.connectionId })
    .from(session)
    .where(
      and(
        eq(session.organizationId, org),
        eq(session.jobId, String(payload.jobId)),
        isNotNull(session.leaseId),
      ),
    );
  if (row) await runConnection(hub, org, row.id, true);
};
export const lictoryEffects: Effects = { "lictory.finished": deliver, "lictory.pushed": deliver };
