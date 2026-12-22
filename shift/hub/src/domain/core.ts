import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { ApiErrorKind, LiveEvent, Machine } from "@lictory/shift-contracts";
import { eq, sql } from "drizzle-orm";
import type { Config } from "../config.ts";
import type { Database, Executor, Transaction } from "../db/client.ts";
import { auditEntry, auditWebhook, outbox } from "../db/schema.ts";
import type { Bus } from "../live/bus.ts";

export type Hub = { db: Database; config: Config; bus: Bus };

/** Refused, with a message for the person: what failed and what to do. */
export class ShiftError extends Error {
  readonly kind: ApiErrorKind;
  constructor(kind: ApiErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}
export const notFound = (what: string) =>
  new ShiftError("not_found", `This ${what} does not exist, or you cannot see it.`);

/** The only way to take a transition. */
export function requireStep<S extends string, A extends string>(
  machine: Machine<S, A>,
  state: S,
  step: A,
): void {
  if (!machine.allows(state, step)) throw new ShiftError("conflict", machine.steps[step].refused);
}

const alphabet = "abcdefghijkmnpqrstuvwxyz23456789"; // 32 characters: a byte maps without bias
const random = (length: number) =>
  Array.from(randomBytes(length), (b) => alphabet[b & 31]).join("");
/** Lowercase letters and digits, so a job's id can be its host name. */
export const newId = (kind: string) => `${kind}${random(20)}`;
export const newSecret = (prefix: string) => `${prefix}_${randomBytes(32).toString("base64url")}`;
export const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export const sameHash = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export type Actor = {
  kind: "person" | "service" | "system" | "node";
  id: string;
  name: string;
  tokenId?: string;
};
export type Topic = LiveEvent["topic"] | "work" | "input" | "sweep";

/** What a write can add to its own transaction: an audit entry, a queued effect, a live notice. */
export type Write = {
  tx: Transaction;
  organizationId: string;
  audit(
    actor: Actor,
    action: string,
    target: { kind: string; id: string; name?: string },
    data?: Record<string, unknown>,
  ): Promise<void>;
  /** Queues an effect on another system. Queued again under the same key it changes nothing. */
  enqueue(kind: string, key: string, payload: Record<string, unknown>, runAt?: Date): Promise<void>;
  notify(topic: Topic, id: string, projectId?: string): Promise<void>;
};

export function write<T>(
  hub: Pick<Hub, "db">,
  organizationId: string,
  run: (w: Write) => Promise<T>,
): Promise<T> {
  return hub.db.transaction((tx) => run(writer(tx, organizationId)));
}
export const writer = (tx: Transaction, organizationId: string): Write => ({
  tx,
  organizationId,
  audit: async (actor, action, target, data = {}) => {
    const [entry] = await tx
      .insert(auditEntry)
      .values({ organizationId, actor, action, target, data })
      .returning({ id: auditEntry.id });
    const [hook] = await tx
      .select({ secretId: auditWebhook.secretId })
      .from(auditWebhook)
      .where(eq(auditWebhook.organizationId, organizationId));
    if (hook)
      await writer(tx, organizationId).enqueue("audit.deliver", `audit:${entry!.id}`, {
        entryId: entry!.id,
        secretId: hook.secretId,
      });
  },
  enqueue: async (kind, key, payload, runAt) => {
    await tx
      .insert(outbox)
      .values({ id: newId("fx"), organizationId, kind, key, payload, ...(runAt && { runAt }) })
      .onConflictDoNothing({ target: outbox.key });
    await tx.execute(
      sql`select pg_notify('shift', ${JSON.stringify({ organizationId, topic: "outbox", id: kind })})`,
    );
  },
  notify: async (topic, id, projectId) => {
    await tx.execute(
      sql`select pg_notify('shift', ${JSON.stringify({ organizationId, topic, id, projectId })})`,
    );
  },
});

/** The database's clock: leases must not depend on how well the hubs' clocks agree. */
export async function databaseNow(tx: Executor): Promise<Date> {
  const [row] = await tx.execute<{ now: string }>(sql`select clock_timestamp()::text as now`);
  return new Date(row!.now);
}

/** The message of a failed query repeats its parameters, credentials among them. Its cause does not. */
export function rootCause(error: unknown): Error {
  let cause = error;
  while (cause instanceof Error && cause.cause instanceof Error) cause = cause.cause;
  return cause instanceof Error ? cause : new Error(String(cause));
}
/** Logs a failure we did not expect. */
export function logError(error: unknown, facts: Record<string, unknown>): void {
  const { message, stack } = rootCause(error);
  console.error(JSON.stringify({ level: "error", message, ...facts, stack }));
}
