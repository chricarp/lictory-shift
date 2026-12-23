import { jobMachine } from "@lictory/shift-contracts";
import { and, desc, eq, gt, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { setTimeout as delay } from "node:timers/promises";
import type { z } from "zod";
import { organization } from "../db/auth-schema.ts";
import type { Executor } from "../db/client.ts";
import {
  attempt,
  change,
  connection,
  job,
  jobEvent,
  jobInput,
  lictorySession as session,
  modelConnection,
  agent,
  project,
} from "../db/schema.ts";
import {
  databaseNow,
  logError,
  newId,
  ShiftError,
  write,
  type Actor,
  type Hub,
  type Write,
} from "../domain/core.ts";
import {
  addInput,
  cancelLocked,
  lockJob,
  moveJob,
  saveJob,
  wakeParked,
  type JobRow,
} from "../domain/jobs.ts";
import { readSecret } from "../domain/secrets.ts";
import { mayPublish } from "../domain/work.ts";
import { configOf, disable, listOf, scope, type Link } from "./connections.ts";
import { dispatch } from "./dispatch.ts";
import { applyInputs, batch, refuseUnreadable } from "./events.ts";
import { fleet, later } from "./fleet.ts";
import { nowhere } from "./git.ts";
import { letGo } from "./projects.ts";
import * as wire from "./protocol.ts";
import { address, allows } from "./repositories.ts";
import {
  active,
  closeSession,
  lictoryActor,
  readAssignment,
  remember,
  same,
  storeGit,
  type Session,
} from "./sessions.ts";
import { givesBack } from "./waits.ts";

const lost = "Lictory no longer holds this session for Shift. Retry it there.";
const revoked = "Lictory revoked the runner. Reconnect with a new token.";
const broken = "Shift failed at its round with Lictory. The hub's log says why.";
class Superseded extends Error {}
const deadline = sql`clock_timestamp()+interval '20 seconds'`;

// Every network call is shorter than the worker lease. Every result commits
// under that same fence. A process resuming after takeover can do neither.
function bridge(hub: Hub, link: Link, credential: string, given?: Given) {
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
    if (path !== "/heartbeat") await given?.pace();
    await save(async (w) => {
      await w.tx.update(connection).set({ runnerUntil: deadline }).where(mine);
    });
    return wire.post(configOf(link).url, credential, path, data, schema);
  }
  return { hub, link, save, send };
}
type Bridge = ReturnType<typeof bridge>;

/** So many sessions work here at once, and so many leases a heartbeat renews with those that wait for a person. */
const [MOST, LEASES] = [64, 256];
/** What this connection holds. Lictory, too, counts no session that waits for a person. */
async function holds(hub: Hub, org: string, id: string) {
  const rows = await hub.db
    .select({ s: session, parked: isNotNull(job.parkedAt) })
    .from(session)
    .leftJoin(job, and(eq(job.id, session.jobId), eq(job.organizationId, session.organizationId)))
    .where(active(org, id));
  const working = rows.filter((r) => !r.parked).length;
  return { rows, working, full: working >= MOST || rows.length >= LEASES };
}
/** Lictory reads 256 KiB of a heartbeat. */
const HEARTBEAT = 255 * 1024;
/** What a long poll was given. The round that stores it takes it out, so no session is stored twice. */
type Given = {
  claimed: wire.Assignment | null;
  failed: Map<string, string>;
  rate: number;
  pace(): Promise<void>;
};

async function cycle(b: Bridge, given?: Given) {
  const { hub, link, save, send } = b;
  const { organizationId: org, id } = link;
  const now = await databaseNow(hub.db);
  const { rows, working, full } = await holds(hub, org, id);
  const held = await Promise.all(
    rows.map(async ({ s }) => ({ s, a: await readAssignment(hub, s) })),
  );
  const runs = await fleet(hub, hub.db, org);
  // Older servers accept 64 renewals at once. Repeat the same offer so
  // a smaller last batch never changes what Lictory sees.
  const sessions = held.map(({ a }) => ({ sessionId: a.sessionId, leaseToken: a.leaseToken }));
  const report = runs.report(working);
  const batches = [];
  do batches.push(sessions.splice(0, MOST));
  while (sessions.length);
  const room =
    HEARTBEAT -
    Math.max(
      ...batches.map((sessions) => Buffer.byteLength(JSON.stringify({ ...report, sessions }))),
    );
  const fleetReport = runs.offers(listOf(link), room);
  const beats = await Promise.all(
    batches.map((sessions) =>
      send("/heartbeat", { ...report, sessions, fleet: fleetReport }, wire.beat),
    ),
  );
  const heartbeat = beats[0]!;
  const leases = new Map(
    beats.flatMap((beat) => beat.leases.map((l) => [l.sessionId, l] as const)),
  );
  if (given) {
    given.rate = heartbeat.requestsPerSecond;
    for (const key of given.failed.keys()) if (!leases.has(key)) given.failed.delete(key);
  }
  const until = (end: string | null | undefined) => {
    const ttl = end ? Date.parse(end) - Date.parse(heartbeat.serverTime) : 0;
    return ttl > 5000 ? new Date(now.getTime() + Math.min(80_000, ttl - 5000)) : null;
  };
  const live = await save(async (w, latest) => {
    const remaining = [];
    for (const entry of held) {
      const { s } = entry;
      const reply = leases.get(s.sessionId);
      const expiresAt = reply?.held ? until(reply.leaseExpiresAt) : null;
      if (!expiresAt) {
        await closeSession(w, s, reply?.status === "canceled" ? "Canceled in Lictory." : lost);
        continue;
      }
      await w.tx.update(session).set({ expiresAt }).where(same(s));
      remaining.push({ ...entry, status: reply!.status });
    }
    const config = { ...configOf(latest), lastSeenAt: now.toISOString() };
    await w.tx.update(connection).set({ config, problem: null }).where(scope(org, id));
    if (latest.problem || !configOf(latest).lastSeenAt) await w.notify("settings", id);
    await letGo(hub, w, listOf(latest), lictoryActor(id));
    return remaining;
  });
  const rounds = await Promise.allSettled(live.map(({ s, a, status }) => go(s, a, status)));
  const ended = rounds.find((r) => r.status === "rejected");
  if (ended) throw ended.reason;
  if (given ? !given.claimed : full || live.some(({ s }) => !s.jobId)) return;
  const a = given?.claimed ?? (await send("/claim", { wait: 0 }, wire.assignment.nullable()));
  if (!a) return;
  if (a.organizationId !== configOf(link).organizationId) throw new wire.RunnerError("revoked");
  const expiresAt = until(a.leaseExpiresAt);
  const s = expiresAt && (await save((w) => remember(hub, w, id, a, expiresAt)));
  if (given) given.claimed = null;
  if (s) await go(s, a, "assigned");

  /** What fails for one session is that session's alone. The next round tries again. */
  async function go(s: Session, a: wire.Assignment, status: string | null) {
    try {
      await sync(b, s, a, { status, check: runs.check });
      given?.failed.delete(s.sessionId);
    } catch (e) {
      if (e instanceof Superseded) throw e;
      if (e instanceof wire.RunnerError && e.kind === "revoked") throw e;
      const cause = e instanceof wire.RunnerError ? e.why : "internal";
      if (given?.failed.get(s.sessionId) === cause) return;
      given?.failed.set(s.sessionId, cause);
      logError(e, { task: "lictory", connection: id, session: s.sessionId, ...wire.factsOf(e) });
    }
  }
}

/** What this claim used. Lictory adds up a session's claims. */
function usage(row: JobRow, before: Session["usedBefore"], model: string | null) {
  const inputTokens = Math.max(0, row.inputTokens - before.inputTokens);
  const outputTokens = Math.max(0, row.outputTokens - before.outputTokens);
  if (!inputTokens && !outputTokens) return undefined;
  const cost = row.costMicroUsd === null ? null : row.costMicroUsd - (before.costMicroUsd ?? 0);
  return {
    inputTokens,
    outputTokens,
    // Lictory shows no turns for 0. The gateway counts calls, which are not turns.
    turns: 0,
    ...(model && { model }),
    ...(cost !== null && cost >= 0 && cost <= 1e12 && { costUsd: cost / 1e6 }),
  };
}

/** The input an agent's complete last turn had heard, or null while it works or waits for a person. */
async function turnDone(db: Executor, row: JobRow): Promise<number | null> {
  if (!jobMachine.allows(row.state, "proceed")) return null;
  const [last] = await db
    .select({ data: jobEvent.data })
    .from(jobEvent)
    .where(
      and(
        eq(jobEvent.organizationId, row.organizationId),
        eq(jobEvent.jobId, row.id),
        eq(jobEvent.type, "status"),
      ),
    )
    .orderBy(desc(jobEvent.seq))
    .limit(1);
  return last?.data.phase === "idle" && typeof last.data.done === "number" ? last.data.done : null;
}

/** What the agent said last. A job that ended while it was parked brought no summary with it. */
async function lastWords(db: Executor, row: JobRow): Promise<string> {
  const [last] = await db
    .select({ text: sql<string>`${jobEvent.data}->>'text'` })
    .from(jobEvent)
    .where(
      and(
        eq(jobEvent.organizationId, row.organizationId),
        eq(jobEvent.jobId, row.id),
        eq(jobEvent.type, "message"),
        sql`not ${jobEvent.data} ?| array['partial', 'agent']`,
      ),
    )
    .orderBy(desc(jobEvent.seq))
    .limit(1);
  return last?.text ?? "";
}

/** Ends a job whose agent is done, now that Lictory waits for no one: its work is published. */
const ASKS = "Waits for an answer in Lictory.";
async function finish(w: Write, jobId: string, by: Actor) {
  const row = await lockJob(w.tx, w.organizationId, jobId);
  const done = await turnDone(w.tx, row);
  if (done === null) return;
  const later = await w.tx
    .select({ kind: jobInput.kind })
    .from(jobInput)
    .where(
      and(
        eq(jobInput.organizationId, w.organizationId),
        eq(jobInput.jobId, row.id),
        gt(jobInput.seq, done),
      ),
    );
  const kinds = new Set(later.map((i) => i.kind));
  // It goes on with what it has not heard yet.
  if (["message", "answer", "interrupt"].some((k) => kinds.has(k as InputKind))) return;
  if (!row.parkedAt) {
    if (!kinds.has("finish")) await addInput(w, row, "finish", {}, by);
  } else if (row.readOnly) await moveJob(w, row, "finish", "completed", {}, by);
  else await wakeParked(w, row, "publish", by);
}
type InputKind = typeof jobInput.$inferSelect.kind;

type Now = { status: string | null; check: Awaited<ReturnType<typeof fleet>>["check"] };
async function sync(b: Bridge, s: Session, a: wire.Assignment, { status, check }: Now) {
  const { hub, link, save, send } = b;
  const org = s.organizationId;
  const by = lictoryActor(s.connectionId);
  const call = <T>(path: string, schema: z.ZodType<T>, data: Record<string, unknown> = {}) =>
    send(`/sessions/${s.sessionId}/${path}`, { leaseToken: a.leaseToken, ...data }, schema);
  /** Lictory did not hear why it cannot start here, so this is no failure: it waits in its queue. */
  async function giveBack(reason: wire.WorkWait, used?: ReturnType<typeof usage>) {
    await call("release", wire.started, { reason, ...(used && { usage: used }) });
    await save((w) => closeSession(w, s));
  }
  try {
    if (!s.jobId) {
      const refused = await call("workspace", wire.workspace)
        .then(({ repository }) => save((w, latest) => dispatch(hub, w, latest, s, a, repository)))
        .catch((error) => {
          if (error instanceof ShiftError) return { text: error.message, until: null };
          if (error instanceof wire.RunnerError && error.kind === "invalid")
            return {
              text: "Shift cannot read this session's repository. Check its connection in Lictory.",
              until: null,
            };
          throw error;
        });
      return await (refused ? giveBack(refused) : call("start", wire.started));
    }
    // A hub that stopped between the two.
    if (status === "assigned") await call("start", wire.started);
    // Read before Lictory is asked: a question the agent asked in its last turn is there by then.
    const before = await jobOf(hub, s);
    const quiet = (await turnDone(hub.db, before.row)) !== null;
    const inbox = await call("inputs", wire.inbox, { after: s.inputCursor, wait: 0 });
    if (inbox.inputs.length) await save((w) => applyInputs(w, s, inbox.inputs));
    const asks = inbox.waitingOnAnswer ?? false;
    if (quiet && !asks && !inbox.inputs.length && !s.returned)
      await save((w) => finish(w, s.jobId!, by));
    if (quiet && asks && before.row.wait?.text !== ASKS)
      await save(async (w) => {
        const row = await lockJob(w.tx, org, s.jobId!);
        if ((await turnDone(w.tx, row)) !== null)
          await saveJob(w, row, { reason: ASKS, wait: { on: "person", text: ASKS } });
      });
    await save(async (w) => refuseUnreadable(w, await lockJob(w.tx, org, s.jobId!)));
    const found = await jobOf(hub, s);
    const { model, target, connection: models } = found;
    let { row } = found;
    const ended = !jobMachine.allows(row.state, "cancel");
    if (!ended && s.gitExpiresAt && s.gitExpiresAt.getTime() < Date.now() + 60_000)
      await renewGit(b, s, found, () => call("workspace", wire.workspace));

    const key = target.cloneUrl === nowhere(hub) ? null : address(target.cloneUrl);
    const barred =
      key && !allows(configOf(link), key) ? later(`Shift takes no more work in ${key}.`) : null;
    const { back, stuckSince } =
      s.returned || barred || found.live
        ? { back: s.returned ?? barred, stuckSince: null }
        : givesBack(
            row,
            check(target, { agent: found.agent, connection: models }, row),
            s.stuckSince,
          );
    if (stuckSince?.getTime() !== s.stuckSince?.getTime())
      await save(async (w) => {
        await w.tx.update(session).set({ stuckSince }).where(same(s));
      });
    if (back && !s.returned)
      row = await save(async (w) => {
        const latest = await lockJob(w.tx, org, row.id);
        // A machine took it meanwhile.
        if (latest.state !== row.state || !jobMachine.allows(latest.state, "cancel")) return latest;
        await cancelLocked(w, latest, by, `Back in Lictory's queue. ${back.text}`);
        await w.tx.update(session).set({ returned: back }).where(same(s));
        s = { ...s, returned: back };
        return lockJob(w.tx, org, row.id);
      });

    const events = await batch(hub.db, s, row, asks);
    let acked = s.acked;
    const used = usage(row, s.usedBefore, model);
    if (events.length) {
      const url = new URL(hub.config.SHIFT_URL);
      const jobUrl = url.origin + "/jobs/" + row.id;
      const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
      const response = await call("events", wire.acknowledged, {
        ...((url.protocol === "https:" || local) && { jobUrl }),
        events,
        usage: used,
      });
      if (response.acked > row.lastEventSeq - s.eventBase) throw new wire.RunnerError("answer");
      acked = response.acked;
      await save(async (w) => {
        await w.tx.update(session).set({ acked }).where(same(s));
      });
    }
    if (acked !== row.lastEventSeq - s.eventBase) return;
    // A stopped agent's work is saved first.
    if (s.returned) return found.live ? undefined : await giveBack(s.returned, used);
    if (jobMachine.allows(row.state, "cancel") || inbox.inputs.length === 100) return;
    // People cancel this job in Lictory alone, which ends the claim. Here it was given up.
    const { headSha: head, problem } = found.change;
    const kept = !row.readOnly && (await mayPublish(hub.db, org, row.id));
    const success = jobMachine.allows(row.state, "followUp") && !kept;
    const body = {
      outcome: success ? "completed" : "failed",
      ...(success && head && !row.readOnly && { branch: row.branch, headSha: head }),
      summary: (row.summary ?? (await lastWords(hub.db, row))).slice(0, 12_000),
      ...(!success && {
        error: (
          row.error ??
          (kept ? (problem ?? "The branch could not be pushed. Its work is kept: retry.") : null) ??
          row.reason ??
          "Stopped in Shift."
        ).slice(0, 4000),
      }),
      lastSeq: acked,
      usage: used,
    };
    // Lictory keeps a receipt, so an answer lost on the way is asked for once more.
    await call("complete", wire.complete, body).catch((error) => {
      if (!(error instanceof wire.RunnerError && error.kind === "unavailable")) throw error;
      return call("complete", wire.complete, body);
    });
    await save((w) => closeSession(w, s));
  } catch (e) {
    if (e instanceof wire.RunnerError && e.kind === "lease_lost")
      return save((w) => closeSession(w, s, lost));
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

async function jobOf(hub: Hub, s: Session) {
  const org = s.organizationId;
  const [found] = await hub.db
    .select({
      row: job,
      change,
      agent,
      model: agent.model,
      connection: modelConnection,
      target: project,
      live: sql<boolean>`exists (select 1 from ${attempt} a where a.organization_id = ${org}
        and a.job_id = ${job.id} and a.ended_at is null)`,
    })
    .from(job)
    .innerJoin(change, and(eq(change.jobId, job.id), eq(change.organizationId, org)))
    .innerJoin(agent, and(eq(agent.id, job.agentId), eq(agent.organizationId, org)))
    .leftJoin(
      modelConnection,
      and(eq(modelConnection.id, agent.connectionId), eq(modelConnection.organizationId, org)),
    )
    .innerJoin(project, and(eq(project.id, job.projectId), eq(project.organizationId, org)))
    .where(and(eq(job.organizationId, org), eq(job.id, s.jobId!)));
  if (!found) throw new wire.RunnerError("lease_lost");
  return found;
}

/** Fetches the credential again. Without a new one the job goes on until it needs the code host. */
async function renewGit(
  { hub, save }: Bridge,
  s: Session,
  { row, target }: Awaited<ReturnType<typeof jobOf>>,
  ask: () => Promise<z.output<typeof wire.workspace>>,
) {
  try {
    const { repository } = await ask();
    if (repository && address(repository.url) === address(target.cloneUrl))
      if (repository.branch === row.branch) await save((w) => storeGit(hub, w, s, repository));
  } catch (error) {
    const refused = error instanceof wire.RunnerError && error.kind === "invalid";
    if (!refused && !(error instanceof ShiftError)) throw error;
  }
}

/** One round with Lictory. Null: it did not get through, or another worker is at it. */
export async function runConnection(hub: Hub, org: string, id: string, given?: Given) {
  const owner = newId("worker");
  const [link] = await write(hub, org, (w) =>
    w.tx
      .update(connection)
      .set({ runnerOwner: owner, runnerUntil: deadline })
      .where(
        and(
          scope(org, id),
          isNotNull(connection.secretId),
          or(isNull(connection.runnerUntil), lte(connection.runnerUntil, sql`clock_timestamp()`)),
        ),
      )
      .returning(),
  );
  if (!link) return null;
  try {
    const credential = await readSecret(hub.db, hub.config, org, "lictory:" + id, link.secretId!);
    await cycle(bridge(hub, link, credential, given), given);
    return { url: configOf(link).url, credential };
  } catch (e) {
    if (e instanceof Superseded) return null;
    await write(hub, org, async (w) => {
      const mine = and(scope(org, id), eq(connection.runnerOwner, owner));
      const [latest] = await w.tx.select().from(connection).where(mine).for("update");
      if (!latest) return;
      if (e instanceof wire.RunnerError && e.kind === "revoked")
        return disable(w, latest, lictoryActor(id), revoked);
      const problem = `${e instanceof wire.RunnerError ? e.message : broken} Shift tries again.`;
      // It tries every two seconds, and says each thing once.
      if (latest.problem === problem) return;
      logError(e, { task: "lictory", connection: id, ...wire.factsOf(e) });
      await w.tx.update(connection).set({ problem }).where(mine);
      await w.notify("settings", id);
    });
    return null;
  } finally {
    await write(hub, org, async (w) => {
      await w.tx
        .update(connection)
        .set({ runnerOwner: null, runnerUntil: null })
        .where(and(scope(org, id), eq(connection.runnerOwner, owner)));
    });
  }
}

const BEAT_MS = 15_000;
const RETRY_MS = 2000;
/** Lictory answers a poll at once when there is something, and otherwise after this. */
const POLL_SECONDS = 20;

/**
 * Keeps a connection going. Rounds do all the work and fence every write. Between them long polls
 * wait for work and for what people say, and only tell when to go round again, as this hub's own
 * notices do.
 */
async function serve(hub: Hub, org: string, id: string, signal: AbortSignal) {
  // Polls and short requests share the same allowance. Reserve room for
  // heartbeats, which never wait behind a batch of session requests.
  let nextRequest = 0;
  const given: Given = {
    claimed: null,
    failed: new Map(),
    rate: 20,
    async pace() {
      const now = Date.now();
      const at = Math.max(now - 1000, nextRequest);
      nextRequest = at + 1000 / (given.rate - 2);
      if (at > now) await delay(at - now);
    },
  };
  let jobs = new Set<string | null>();
  let woken = false;
  let wake = () => {};
  const rouse = () => ((woken = true), wake());
  signal.addEventListener("abort", rouse);
  const unsubscribe = hub.bus.subscribe((n) => {
    if (n.organizationId !== org || ["outbox", "sweep"].includes(n.topic)) return;
    if (!["log", "input", "usage"].includes(n.topic) || jobs.has(n.id)) rouse();
  });
  const waiting = new Set<string>();
  /** Asks again and again until something came. The next round says why a poll failed. */
  const listen = async (key: string, ask: () => Promise<boolean>) => {
    if (waiting.has(key)) return;
    waiting.add(key);
    const came = await (async () => {
      while (!signal.aborted && !(await ask()));
      return true;
    })().catch((e: unknown) => !key || (e instanceof wire.RunnerError && e.kind === "lease_lost"));
    waiting.delete(key);
    // One session that cannot be read does not hurry the round of all.
    if (came) rouse();
  };
  try {
    while (!signal.aborted) {
      woken = false;
      const began = Date.now();
      const at = await runConnection(hub, org, id, given).catch((error: unknown) => {
        logError(error, { task: "lictory", connection: id });
        return null;
      });
      const next = at ? BEAT_MS : RETRY_MS;
      if (at) {
        const poll = async <T>(path: string, data: object, schema: z.ZodType<T>) => {
          await given.pace();
          return wire.post(at.url, at.credential, path, { ...data, wait: POLL_SECONDS }, schema, {
            ms: (POLL_SECONDS + 10) * 1000,
            signal,
          });
        };
        const { rows, full } = await holds(hub, org, id);
        jobs = new Set(rows.map(({ s }) => s.jobId));
        if (!full && !given.claimed)
          void listen("", async () => {
            given.claimed = await poll("/claim", {}, wire.assignment.nullable());
            return given.claimed !== null;
          });
        for (const { s } of rows)
          void listen(s.sessionId, async () => {
            const { leaseToken } = await readAssignment(hub, s);
            const data = { leaseToken, after: s.inputCursor };
            const { inputs } = await poll(`/sessions/${s.sessionId}/inputs`, data, wire.inbox);
            return inputs.length > 0;
          });
      }
      const rest = (ms: number) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          wake = () => (clearTimeout(timer), resolve());
          if (signal.aborted) wake();
        });
      if (!woken) await rest(next);
      const soonest = began + 1000 - Date.now();
      if (!signal.aborted && soonest > 0) await rest(soonest);
    }
  } finally {
    unsubscribe();
  }
}

/** Serves every connection there is, from when it is made until it is disconnected. */
export function lictoryServers(hub: Hub) {
  const running = new Map<string, { stop: AbortController; done: Promise<void> }>();
  return {
    async run() {
      const links = await hub.db
        .select({ id: connection.id, org: organization.id })
        .from(organization)
        .innerJoin(connection, eq(connection.organizationId, organization.id))
        .where(and(eq(connection.kind, "lictory"), isNotNull(connection.secretId)));
      for (const [id, { stop }] of running)
        if (!links.some((l) => l.id === id)) {
          stop.abort();
          running.delete(id);
        }
      for (const { id, org } of links) {
        if (running.has(id)) continue;
        const stop = new AbortController();
        running.set(id, { stop, done: serve(hub, org, id, stop.signal) });
      }
    },
    async stop() {
      for (const { stop } of running.values()) stop.abort();
      await Promise.all([...running.values()].map((r) => r.done));
    },
  };
}
