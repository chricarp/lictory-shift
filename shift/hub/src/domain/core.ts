import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { ApiErrorKind, LiveEvent, Machine } from "@lictory/shift-contracts";
import { and, eq, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { Config } from "../config.ts";
import type { Database, Executor, Transaction } from "../db/client.ts";
import { user } from "../db/auth-schema.ts";
import {
  apiToken,
  auditEntry,
  connection,
  job,
  jobRequest,
  modelConnection,
  node,
  outbox,
  pool,
  agent,
  project,
  schedule,
} from "../db/schema.ts";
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
  kind: "person" | "service" | "system" | "machine";
  id: string;
  name: string;
  tokenId?: string;
};
export type Topic = LiveEvent["topic"] | "work" | "outbox" | "input" | "sweep";

export type Subject = { kind: string; id: string; name?: string };

/** What an entry's subject is called now. The log must read without the rows it names. */
async function subjectName(tx: Transaction, organizationId: string, { kind, id }: Subject) {
  if (kind === "person")
    return (await tx.select({ name: user.name }).from(user).where(eq(user.id, id)))[0]?.name;
  if (kind === "job") {
    const [row] = await tx
      .select({ key: project.key, number: job.number, title: job.title })
      .from(job)
      .innerJoin(project, eq(project.id, job.projectId))
      .where(and(eq(job.id, id), eq(job.organizationId, organizationId)));
    return row && `${row.key}-${row.number} ${row.title}`;
  }
  const from = {
    project: [project, project.name],
    agent: [agent, agent.name],
    machine: [node, node.name],
    pool: [pool, pool.name],
    schedule: [schedule, schedule.title],
    request: [jobRequest, jobRequest.title],
    connection: [connection, connection.name],
    model_connection: [modelConnection, modelConnection.name],
    token: [apiToken, apiToken.name],
  } as const;
  const [table, name] = from[kind as keyof typeof from] ?? [];
  if (!table) return undefined;
  const [row] = await tx
    .select({ name })
    .from(table)
    .where(and(eq(table.id, id), eq(table.organizationId, organizationId)));
  return row?.name;
}

/** What a write can add to its own transaction: an audit entry, a queued effect, a live notice. */
export type Write = {
  tx: Transaction;
  organizationId: string;
  audit(
    actor: Actor,
    action: string,
    target: Subject,
    data?: Record<string, unknown>,
    outcome?: "refused" | "failed",
  ): Promise<void>;
  /** Queues an effect on another system. Queued again under the same key it changes nothing. */
  enqueue(kind: string, key: string, payload: Record<string, unknown>, runAt?: Date): Promise<void>;
  notify(topic: Topic, id: string, projectId?: string, states?: LiveEvent["states"]): Promise<void>;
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
  audit: async ({ name, ...actor }, action, target, data = {}, outcome) => {
    const about = target.name ?? (await subjectName(tx, organizationId, target)) ?? null;
    await tx.insert(auditEntry).values({
      organizationId,
      actor,
      action,
      target: { kind: target.kind, id: target.id },
      data,
      outcome,
      names: { actor: name, target: about },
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
  notify: async (topic, id, projectId, states) => {
    await tx.execute(
      sql`select pg_notify('shift', ${JSON.stringify({ organizationId, topic, id, projectId, states })})`,
    );
  },
});

/** The database's clock: leases must not depend on how well the hubs' clocks agree. */
export async function databaseNow(tx: Executor): Promise<Date> {
  const [row] = await tx.execute<{ now: string }>(sql`select clock_timestamp()::text as now`);
  return new Date(row!.now);
}

/** Whether Shift can push to a project's repository. Otherwise each of its jobs ends with a patch. */
export const takesPush = (hub: Hub, p: { connectionId: string | null }) =>
  p.connectionId !== null || hub.config.SHIFT_LOCAL_REPOSITORIES;

/** The message of a failed query repeats its parameters, credentials among them. Its cause does not. */
export function rootCause(error: unknown): Error {
  let cause = error;
  while (cause instanceof Error && cause.cause instanceof Error) cause = cause.cause;
  return cause instanceof Error ? cause : new Error(String(cause));
}
/** One row of an organization, or the join to it: an ID alone never finds another tenant's. */
export const own = (
  table: { id: PgColumn; organizationId: PgColumn },
  organizationId: string | PgColumn,
  id: string | PgColumn,
) => and(eq(table.organizationId, organizationId), eq(table.id, id));

/** One line for whoever runs the hub. IDs, machines and fixed words: no names of people, no text of a job. */
export const logLine = (
  level: "info" | "warn" | "error",
  message: string,
  facts: Record<string, unknown> = {},
): void =>
  console[level](JSON.stringify({ time: new Date().toISOString(), level, message, ...facts }));
// The same disconnect reaches all eight delivery slots, every timer and the API.
let lastDisconnect: number | undefined;
export function databaseBack() {
  // One connection can still be healthy while the others are dropping.
  if (lastDisconnect === undefined || performance.now() - lastDisconnect < 5000) return;
  logLine("info", "The database is back.");
  lastDisconnect = undefined;
}
export const databaseAway = () => lastDisconnect !== undefined;
/** Logs a failure we did not expect. */
export function logError(error: unknown, facts: Record<string, unknown>): void {
  const cause = rootCause(error);
  const { message, stack } = cause;
  const code = (cause as NodeJS.ErrnoException).code ?? "";
  if (
    /^(CONNECTION_(CLOSED|ENDED|DESTROYED)|57P0[123]|08[0-9A-Z]{3}|53300)$/.test(code) ||
    (/^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH)$/.test(code) &&
      // The driver says which query it was for. A mail server can refuse a connection, too.
      "query" in cause)
  ) {
    if (lastDisconnect === undefined)
      logLine("error", "Cannot reach the database. Retrying.", { code });
    lastDisconnect = performance.now();
    return;
  }
  logLine("error", message, { ...facts, stack });
}
