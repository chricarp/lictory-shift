import type { auditFilter, auditWebhookInput } from "@lictory/shift-contracts";
import { setTimeout as sleep } from "node:timers/promises";
import { and, asc, desc, eq, gt, gte, lt, lte, notInArray, sql } from "drizzle-orm";
import type { z } from "zod";
import type { Database, Executor } from "../db/client.ts";
import { auditEntry, auditSeal, auditWebhook, authLimit } from "../db/schema.ts";
import { actor, refresh, requireCan, type Principal } from "../domain/access.ts";
import {
  hash,
  logError,
  rootCause,
  ShiftError,
  write,
  type Hub,
  type Subject,
} from "../domain/core.ts";
import { deliver, retryDelay, type Destination } from "../domain/deliveries.ts";
import { lockOrganization } from "../domain/organizations.ts";
import { deleteSecret, readSecret, storeSecret } from "../domain/secrets.ts";
import { destination } from "./network.ts";

type Filter = z.infer<typeof auditFilter>;
const sealed = { entry: auditEntry, seq: auditSeal.seq, hash: auditSeal.hash };
type Sealed = { entry: typeof auditEntry.$inferSelect; seq: number; hash: string };
/** An entry as people, exports and receivers get it. */
function view({ entry, seq, hash }: Sealed) {
  const { names, namesDigest: _, actor, target, ...rest } = entry;
  const erased = "Erased";
  return {
    ...rest,
    actor: { ...actor, name: names?.actor ?? erased },
    target: { ...target, name: names ? names.target : erased },
    seq,
    hash,
  };
}

/** Written each time somebody opens a job. They bury what was done. */
const reads = ["transcript.read", "diff.read"];
export async function listAudit(hub: Hub, p: Principal, f: Filter) {
  requireCan(p, "readAudit");
  const rows = await hub.db
    .select(sealed)
    .from(auditEntry)
    .innerJoin(auditSeal, eq(auditSeal.entryId, auditEntry.id))
    .where(
      and(
        eq(auditEntry.organizationId, p.organizationId),
        f.actor ? sql`${auditEntry.actor}->>'id' = ${f.actor}` : undefined,
        f.action ? eq(auditEntry.action, f.action) : undefined,
        f.target ? sql`${auditEntry.target}->>'id' = ${f.target}` : undefined,
        f.outcome ? eq(auditEntry.outcome, f.outcome) : undefined,
        f.reads === "false" ? notInArray(auditEntry.action, reads) : undefined,
        f.from ? gte(auditEntry.at, new Date(f.from)) : undefined,
        f.to ? lte(auditEntry.at, new Date(f.to)) : undefined,
        f.cursor ? lt(auditEntry.id, f.cursor) : undefined,
      ),
    )
    .orderBy(desc(auditEntry.id))
    .limit(f.limit + 1);
  const entries = rows.slice(0, f.limit).map(view);
  return { entries, cursor: rows.length > f.limit ? entries.at(-1)!.id : null };
}

/** Every action the organization's log knows, for a list to choose from. */
export async function auditActions(hub: Hub, p: Principal): Promise<string[]> {
  requireCan(p, "readAudit");
  const rows = await hub.db
    .selectDistinct({ action: auditEntry.action })
    .from(auditEntry)
    .where(eq(auditEntry.organizationId, p.organizationId))
    .orderBy(auditEntry.action);
  return rows.map((r) => r.action);
}

export async function exportAudit(hub: Hub, p: Principal, filter: Filter) {
  requireCan(p, "readAudit");
  const { limit: _, cursor: __, ...asked } = filter;
  await write(hub, p.organizationId, (w) =>
    w.audit(
      actor(p),
      "audit.export",
      { kind: "organization", id: p.organizationId },
      { filter: asked },
    ),
  );
  let cursor = filter.cursor;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const current = await refresh(hub.db, p);
      const page = await listAudit(hub, current, { ...filter, cursor, limit: 500 });
      if (page.entries.length)
        controller.enqueue(Buffer.from(page.entries.map((e) => JSON.stringify(e) + "\n").join("")));
      if (page.cursor === null) controller.close();
      else cursor = page.cursor;
    },
  });
}

const seen = new Map<string, number>();
/**
 * Records something that happens many times over, such as a page that reads a transcript again and
 * again: once for this actor, action and subject in each window, over all hubs.
 */
export async function auditOnce(
  hub: Hub,
  p: Principal,
  action: string,
  target: Subject,
  { minutes, data, outcome }: { minutes: number; data?: object; outcome?: "refused" },
): Promise<void> {
  const by = actor(p);
  const key = hash(JSON.stringify([action, by.id, by.tokenId, target.id, data]));
  if ((seen.get(key) ?? 0) > Date.now()) return;
  if (seen.size > 5000) seen.clear();
  seen.set(key, Date.now() + minutes * 60_000);
  await write(hub, p.organizationId, async (w) => {
    const expiresAt = sql`now() + make_interval(mins => ${minutes})`;
    const first = await w.tx
      .insert(authLimit)
      .values({ key, attempts: 0, expiresAt })
      .onConflictDoUpdate({
        target: authLimit.key,
        set: { expiresAt },
        setWhere: lte(authLimit.expiresAt, sql`now()`),
      })
      .returning({ key: authLimit.key });
    if (first.length) await w.audit(by, action, target, { ...data }, outcome);
  });
}

/** Reading an agent's work counts once an hour, whichever way it is read. */
export const auditRead = (hub: Hub, p: Principal, what: "transcript" | "diff", jobId: string) =>
  auditOnce(hub, p, `${what}.read`, { kind: "job", id: jobId }, { minutes: 60 });

export type AuditCheck = {
  organizationId: string;
  entries: number;
  /** The hash of the newest entry. Keep it elsewhere: whoever can write the database can write a new chain. */
  head: string | null;
  /** The first entry that does not fit, or null. */
  broken: number | null;
};
/** Computes the whole chain again. */
export async function verifyAudit(db: Executor): Promise<AuditCheck[]> {
  const rows = await db.execute<{ organization: string; n: string; head: string; broken: string }>(
    sql`with chain as (
      select s.organization_id, s.seq, s.hash,
        e.id is null or s.seq <> row_number() over w
          or s.hash <> audit_hash(e, coalesce(lag(s.hash) over w, ''))
          or (jsonb_typeof(e.names) = 'object' and e.names_digest <> audit_names_digest(e.names)) as bad
      from audit_seal s
      left join audit_entry e on e.id = s.entry_id and e.organization_id = s.organization_id
      window w as (partition by s.organization_id order by s.seq)
    )
    select organization_id as organization, count(*) as n,
      (array_agg(hash order by seq desc))[1] as head, min(seq) filter (where bad) as broken
    from chain group by organization_id
    union all
    select e.organization_id, 0, null, 0 from audit_entry e
    where not exists (select 1 from audit_seal s where s.entry_id = e.id) group by e.organization_id`,
  );
  return rows.map((r) => ({
    organizationId: r.organization,
    entries: Number(r.n),
    head: r.head,
    broken: r.broken === null ? null : Number(r.broken),
  }));
}

// ---------------------------------------------------------------- delivery

const headSeq = (organizationId: string) =>
  sql<number>`coalesce((select max(${auditSeal.seq}) from ${auditSeal} where ${auditSeal.organizationId} = ${organizationId}), 0)::int`;

export async function readWebhook(hub: Hub, p: Principal) {
  requireCan(p, "manageOrganization");
  const [hook] = await hub.db
    .select({
      url: auditWebhook.url,
      delivered: auditWebhook.deliveredSeq,
      newest: headSeq(p.organizationId),
      deliveredAt: auditWebhook.deliveredAt,
      problem: auditWebhook.problem,
      failingSince: auditWebhook.failingSince,
      nextTryAt: auditWebhook.runAt,
    })
    .from(auditWebhook)
    .where(eq(auditWebhook.organizationId, p.organizationId));
  if (!hook) return null;
  const { delivered, newest, ...rest } = hook;
  return { ...rest, waiting: newest - delivered };
}

/** Long enough for one timeout, and shorter than whoever waits for it. */
const LEAVING_SECONDS = 15;
/** Tells a receiver that it is about to go, after all it did not get yet. Returns how far that is, and what stopped it. */
async function takeLeave(hub: Hub, p: Principal, next: string | null) {
  const { organizationId } = p;
  const mine = eq(auditWebhook.organizationId, organizationId);
  await write(hub, organizationId, async (w) => {
    const by = await refresh(w.tx, p);
    requireCan(by, "manageOrganization");
    await w.audit(actor(by), "audit.webhook.change", {
      kind: "organization",
      id: organizationId,
      name: next ?? "nobody",
    });
  });
  const until = Date.now() + LEAVING_SECONDS * 1000;
  const [head] = await hub.db
    .update(auditWebhook)
    .set({ runAt: sql`now()` })
    .where(mine)
    .returning({ seq: headSeq(organizationId) });
  const seq = head?.seq ?? 0;
  for (;;) {
    // A worker may be at it already.
    await deliverOne(hub, organizationId, LEAVING_SECONDS);
    const [hook] = await hub.db.select().from(auditWebhook).where(mine);
    if (!hook || hook.deliveredSeq >= seq) return { seq, problem: null };
    if (hook.problem) return { seq, problem: hook.problem };
    if (Date.now() > until) return { seq, problem: "It is still taking them." };
    await sleep(200);
  }
}

/** `anyway`: also when the receiver so far does not take what it did not get yet. */
export async function configureWebhook(
  hub: Hub,
  p: Principal,
  input: z.infer<typeof auditWebhookInput> | null,
  anyway = false,
) {
  requireCan(p, "manageOrganization");
  if (input) await destination(hub.config, new URL(input.url));
  const [before] = await hub.db
    .select({ url: auditWebhook.url })
    .from(auditWebhook)
    .where(eq(auditWebhook.organizationId, p.organizationId));
  // With another secret it is still the same receiver, and gets the rest.
  const left =
    before && before.url !== input?.url
      ? await takeLeave(hub, p, input && new URL(input.url).host)
      : null;
  if (left?.problem && !anyway)
    throw new ShiftError(
      "conflict",
      `${new URL(before!.url).host} did not take the last entries. ${left.problem} Repair it, or go on without it. The log will say so.`,
    );
  return write(hub, p.organizationId, async (w) => {
    await lockOrganization(w);
    const by = await refresh(w.tx, p);
    requireCan(by, "manageOrganization");
    const organizationId = w.organizationId;
    const [old] = await w.tx
      .delete(auditWebhook)
      .where(eq(auditWebhook.organizationId, organizationId))
      .returning();
    if (old?.url !== before?.url)
      throw new ShiftError("conflict", "Somebody else just changed the receiver. Look again.");
    if (old) await deleteSecret(w.tx, organizationId, old.secretId);
    if (input) {
      const { url, ...secret } = input;
      const secretId = await storeSecret(
        w.tx,
        hub.config,
        organizationId,
        "audit",
        JSON.stringify(secret),
      );
      // A new destination never receives what was meant for the one before.
      const deliveredSeq = left?.seq ?? old?.deliveredSeq ?? headSeq(organizationId);
      await w.tx.insert(auditWebhook).values({ organizationId, url, secretId, deliveredSeq });
    }
    const undelivered = left && old ? Math.max(0, left.seq - old.deliveredSeq) : 0;
    await w.audit(
      actor(by),
      input ? "audit.webhook.set" : "audit.webhook.remove",
      {
        kind: "organization",
        id: organizationId,
        ...(input && { name: new URL(input.url).host }),
      },
      undelivered ? { undelivered } : {},
    );
    await w.notify("settings", organizationId);
  });
}

/** Tries a receiver that is failing again now. */
export async function retryWebhook(hub: Hub, p: Principal): Promise<void> {
  requireCan(p, "manageOrganization");
  await hub.db
    .update(auditWebhook)
    .set({ runAt: sql`now()` })
    .where(eq(auditWebhook.organizationId, p.organizationId));
}

const LEASE_SECONDS = 120;
/** Sends what each receiver has not got yet, one entry at a time, until it takes it. */
export async function deliverAudit(hub: Hub): Promise<void> {
  const due = await hub.db
    .select({ organizationId: auditWebhook.organizationId })
    .from(auditWebhook)
    .where(
      and(
        lte(auditWebhook.runAt, sql`now()`),
        lt(
          auditWebhook.deliveredSeq,
          sql`(select max(s.seq) from audit_seal s where s.organization_id = ${auditWebhook.organizationId})`,
        ),
      ),
    );
  await Promise.all(due.map(({ organizationId }) => deliverOne(hub, organizationId)));
}
async function deliverOne(
  { db, config }: Hub,
  organizationId: string,
  seconds = LEASE_SECONDS - 30,
): Promise<void> {
  const mine = eq(auditWebhook.organizationId, organizationId);
  // `run_at` is the lease too: whoever moves it ahead sends, and nobody else until then.
  const [hook] = await db
    .update(auditWebhook)
    .set({
      // Read back in milliseconds, and compared with what was read.
      runAt: sql`date_trunc('milliseconds', now()) + make_interval(secs => ${LEASE_SECONDS})`,
    })
    .where(and(mine, lte(auditWebhook.runAt, sql`now()`)))
    .returning();
  if (!hook) return;
  const lease = and(
    mine,
    eq(auditWebhook.secretId, hook.secretId),
    eq(auditWebhook.runAt, hook.runAt),
  );
  let { deliveredSeq } = hook;
  const until = Date.now() + seconds * 1000;
  try {
    const stored = await readSecret(db, config, organizationId, "audit", hook.secretId);
    const to: Destination = { url: hook.url, ...JSON.parse(stored) };
    while (Date.now() < until) {
      const rows = await pending(db, organizationId, deliveredSeq);
      if (!rows.length) break;
      for (const row of rows) {
        if (Date.now() >= until) break;
        await deliver(config, to, `audit:${organizationId}:${row.seq}`, view(row));
        deliveredSeq = row.seq;
        const kept = await db
          .update(auditWebhook)
          .set({ deliveredSeq, deliveredAt: sql`now()` })
          .where(lease)
          .returning({ url: auditWebhook.url });
        // Somebody changed the destination meanwhile.
        if (!kept.length) return;
      }
    }
    await db
      .update(auditWebhook)
      .set({ runAt: sql`now()`, failures: 0, problem: null, failingSince: null })
      .where(lease);
  } catch (error) {
    if (!hook.failures) logError(error, { task: "audit delivery", organizationId });
    await db
      .update(auditWebhook)
      .set({
        runAt: sql`now() + make_interval(secs => ${retryDelay(hook.failures + 1)})`,
        failures: hook.failures + 1,
        problem: rootCause(error).message.slice(0, 500),
        failingSince: sql`coalesce(${auditWebhook.failingSince}, now())`,
      })
      .where(lease);
  }
}
const pending = (db: Database, organizationId: string, after: number) =>
  db
    .select(sealed)
    .from(auditSeal)
    .innerJoin(auditEntry, eq(auditEntry.id, auditSeal.entryId))
    .where(and(eq(auditSeal.organizationId, organizationId), gt(auditSeal.seq, after)))
    .orderBy(asc(auditSeal.seq))
    .limit(100);
