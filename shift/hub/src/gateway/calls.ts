import { liveAttemptStates } from "@lictory/shift-contracts";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { member } from "../db/auth-schema.ts";
import { attempt, budget, gatewayKey, job, modelConnection, usageRecord } from "../db/schema.ts";
import { releaseHold, renewHolds } from "../domain/budgets.ts";
import { hash, logError, write, type Hub } from "../domain/core.ts";
import { lockJob, log } from "../domain/jobs.ts";
import { executionAuthorized, inTime } from "../domain/leases.ts";
import { addUsage } from "../domain/usage.ts";
import { costOf, type Metered } from "./meter.ts";

export const gatewayTimes = {
  /** How often calls in flight are checked against their attempts. */
  checkMs: 5000,
  /** How long a call waits for room in a budget that others may still use up. */
  waitMs: 4 * 60_000,
};

export type Grant = {
  hash: string;
  organizationId: string;
  projectId: string;
  batchId: string | null;
  jobId: string;
  attemptId: string;
  models: string[];
  hostsLimited: boolean;
  budgeted: boolean;
  connection: typeof modelConnection.$inferSelect;
};

/** Keys that work right now: the attempt lives, its lease and deadline hold, its connection is on. */
const working = () =>
  and(
    sql`${gatewayKey.hash} = any(string_to_array(${sql.placeholder("digests")}, ','))`,
    executionAuthorized,
    inArray(attempt.state, [...liveAttemptStates]),
    sql`${attempt.leaseExpiresAt} > clock_timestamp()`,
    inTime(),
    eq(attempt.organizationId, gatewayKey.organizationId),
    eq(modelConnection.organizationId, gatewayKey.organizationId),
    eq(modelConnection.enabled, true),
    isNull(modelConnection.removedAt),
    or(
      isNull(modelConnection.ownerUserId),
      sql`exists (select 1 from ${member} m where m.organization_id = ${gatewayKey.organizationId} and m.user_id = ${modelConnection.ownerUserId})`,
    ),
  );
const keys = (hub: Hub) =>
  hub.db
    .select({
      key: gatewayKey,
      batchId: job.batchId,
      jobId: attempt.jobId,
      projectId: job.projectId,
      connection: modelConnection,
      budgeted: sql<boolean>`exists (select 1 from ${budget} b
        where b.organization_id = ${gatewayKey.organizationId}
        and (b.project_id is null or b.project_id = ${job.projectId}))`,
    })
    .from(gatewayKey)
    .innerJoin(attempt, eq(attempt.id, gatewayKey.attemptId))
    .innerJoin(
      job,
      and(eq(job.id, attempt.jobId), eq(job.organizationId, gatewayKey.organizationId)),
    )
    .innerJoin(modelConnection, eq(modelConnection.id, gatewayKey.connectionId))
    .where(working())
    .prepare("gateway_keys");

const lookups = new WeakMap<Hub, ReturnType<typeof keys>>();
function lookup(hub: Hub, hashes: string[]) {
  let query = lookups.get(hub);
  if (!query) lookups.set(hub, (query = keys(hub)));
  return query.execute({ digests: hashes.join(",") });
}

// Group requests from the same event-loop turn. Never reuse an earlier authorization.
const batches = new WeakMap<Hub, ReturnType<typeof batch>>();
function batch(hub: Hub) {
  const hashes = new Set<string>();
  const result = new Promise<void>((resolve) => setImmediate(resolve)).then(async () => {
    if (batches.get(hub)?.hashes === hashes) batches.delete(hub);
    const rows = await lookup(hub, [...hashes]);
    return new Map(rows.map((r) => [r.key.hash, r]));
  });
  return { hashes, result };
}
export async function grantOf(hub: Hub, key: string): Promise<Grant | null> {
  const digest = hash(key);
  let group = batches.get(hub);
  if (!group || group.hashes.size >= 500) batches.set(hub, (group = batch(hub)));
  group.hashes.add(digest);
  const found = (await group.result).get(digest);
  return found
    ? {
        hash: found.key.hash,
        organizationId: found.key.organizationId,
        attemptId: found.key.attemptId,
        models: found.key.models,
        hostsLimited: found.key.hostsLimited,
        batchId: found.batchId,
        budgeted: found.budgeted || !!found.batchId,
        jobId: found.jobId,
        projectId: found.projectId,
        connection: found.connection,
      }
    : null;
}

type Open = { grant: Grant; holdId: string | null; end: AbortController };

/**
 * The calls this process has in flight. While there are any it looks every few seconds, and at once
 * when an attempt ends, which of their keys still work, and ends the calls of the others.
 */
class Calls {
  readonly #hub: Hub;
  readonly #open = new Set<Open>();
  readonly #settling = new Set<Promise<void>>();
  readonly #told = new Set<string>();
  #timer: NodeJS.Timeout | undefined;
  #unsubscribe: (() => void) | undefined;
  #checked = 0;
  #renewed = 0;
  #checking = false;
  #again = false;

  constructor(hub: Hub) {
    this.#hub = hub;
  }
  count(attemptId: string): number {
    let n = 0;
    for (const { grant } of this.#open) if (grant.attemptId === attemptId) n++;
    return n;
  }
  /** `end.signal` aborts when the attempt may no longer call. Close it when the call is over. */
  begin(grant: Grant): Open & { close(): void } {
    const call: Open = { grant, holdId: null, end: new AbortController() };
    this.#open.add(call);
    if (!this.#timer) {
      this.#checked = Date.now();
      this.#timer = setInterval(() => void this.#check(), gatewayTimes.checkMs);
      this.#unsubscribe = this.#hub.bus.subscribe((n) => {
        // `input` is what a node waits on, so ending an attempt always says it.
        const concerns =
          n.topic === "input"
            ? (o: Open) => o.grant.jobId === n.id
            : n.topic === "settings"
              ? (o: Open) => o.grant.connection.id === n.id
              : null;
        if (concerns && [...this.#open].some(concerns)) void this.#check();
      });
    }
    return Object.assign(call, {
      close: () => {
        this.#open.delete(call);
        if (this.#open.size) return;
        clearInterval(this.#timer);
        this.#unsubscribe?.();
        this.#timer = this.#unsubscribe = undefined;
      },
    });
  }
  async #check(): Promise<void> {
    if (this.#checking) {
      this.#again = true;
      return;
    }
    this.#checking = true;
    try {
      const calls = [...this.#open];
      const hashes = [...new Set(calls.map((c) => c.grant.hash))];
      if (!hashes.length) return;
      const alive = new Set((await lookup(this.#hub, hashes)).map((k) => k.key.hash));
      this.#checked = Date.now();
      for (const call of calls) if (!alive.has(call.grant.hash)) call.end.abort(new AttemptEnded());
      if (Date.now() - this.#renewed > 30_000) {
        this.#renewed = Date.now();
        await renewHolds(
          this.#hub,
          [...this.#open].flatMap((c) => c.holdId ?? []),
        );
      }
    } catch (error) {
      logError(error, { task: "gateway" });
      // Without the database nobody knows whether a lease holds. After its length it no longer counts.
      if (Date.now() - this.#checked > this.#hub.config.SHIFT_LEASE_SECONDS * 1000)
        for (const call of this.#open) call.end.abort(new AttemptEnded());
    } finally {
      this.#checking = false;
      if (this.#again) {
        this.#again = false;
        void this.#check();
      }
    }
  }

  /** Says in the job's log what was refused, each rule once: an agent may try for hours. */
  async refused({ attemptId, organizationId, jobId }: Grant, rule: string, message: string) {
    const key = `${attemptId} ${rule}`;
    if (this.#told.has(key)) return;
    if (this.#told.size >= 10_000) this.#told.clear();
    this.#told.add(key);
    await write(this.#hub, organizationId, async (w) => {
      const row = await lockJob(w.tx, organizationId, jobId);
      await log(w, row, [
        { type: "error", data: { message: `Refused a request to the model. ${message}` } },
      ]);
      await w.notify("log", row.id, row.projectId);
    }).catch((error) => logError(error, { task: "refused model call", jobId }));
  }

  /** Writes down what a call used. Repeated until the database takes it, because the money is spent. */
  settle(call: { id: string; grant: Grant; model: string; atMost: number }, used: Metered) {
    const done = (async () => {
      for (let attempt = 1; ; attempt++)
        try {
          return await record(this.#hub, call, used);
        } catch (error) {
          logError(error, {
            task: "usage",
            call: call.id,
            jobId: call.grant.jobId,
            final: attempt >= 5,
          });
          if (attempt >= 5) return;
          await new Promise((resolve) => setTimeout(resolve, 200 * 3 ** attempt));
        }
    })();
    this.#settling.add(done);
    return done.finally(() => this.#settling.delete(done));
  }
  async close(): Promise<void> {
    for (const call of this.#open) call.end.abort(new AttemptEnded("The hub is restarting."));
    // Ending a call begins its settlement in a later turn.
    await new Promise((resolve) => setImmediate(resolve));
    await Promise.all(this.#settling);
  }
}
export class AttemptEnded extends Error {
  constructor(message = "This attempt has ended, and its model access with it.") {
    super(message);
  }
}

async function record(
  hub: Hub,
  { id, grant, model, atMost }: { id: string; grant: Grant; model: string; atMost: number },
  used: Metered,
): Promise<void> {
  const total = (key: "input" | "cached" | "written" | "output") =>
    used.parts.reduce((sum, p) => sum + p[key], 0);
  const spent = {
    inputTokens: total("input"),
    cachedInputTokens: total("cached"),
    outputTokens: total("output"),
    costMicroUsd: costOf(used, model, grant.connection),
  };
  const { organizationId, projectId, jobId, attemptId } = grant;
  await hub.db.transaction(async (tx) => {
    const [added] = await tx
      .insert(usageRecord)
      .values({
        id,
        organizationId,
        projectId,
        jobId,
        attemptId,
        model,
        source: "gateway",
        ...spent,
        cacheWriteTokens: total("written"),
        estimated: !used.complete,
      })
      .onConflictDoNothing()
      .returning({ id: usageRecord.id });
    if (added) await addUsage(tx, { organizationId, projectId, jobId }, spent, atMost);
    await releaseHold(tx, id);
  });
}

const registries = new WeakMap<Hub, Calls>();
export function callsOf(hub: Hub): Calls {
  let calls = registries.get(hub);
  if (!calls) registries.set(hub, (calls = new Calls(hub)));
  return calls;
}
/** Ends every call in flight and waits until what it used is written down. For a hub that stops. */
export const closeGateway = (hub: Hub): Promise<void> => callsOf(hub).close();
