import { and, eq, inArray, lt, lte, or, sql } from "drizzle-orm";
import { outbox } from "../db/schema.ts";
import { logError, rootCause, type Hub } from "../domain/core.ts";

export type Effect = typeof outbox.$inferSelect;
/** Runs one effect. May run again after a crash, so it first looks whether it already happened. */
export type Effects = Record<string, (hub: Hub, effect: Effect) => Promise<void>>;

/** Trying again cannot help. The handler has recorded what a person has to do. */
export class PermanentError extends Error {}

const LEASE = "2 minutes";
const MAX_ATTEMPTS = 12;
const backoff = (attempts: number) => Math.min(15 * 60, 2 ** attempts);

/** Runs what is due, several at a time. Returns how many it took. */
export async function drainOutbox(hub: Hub, effects: Effects, limit = 8): Promise<number> {
  const due = and(
    lte(outbox.runAt, sql`now()`),
    inArray(outbox.kind, Object.keys(effects)),
    or(
      eq(outbox.state, "queued"),
      and(eq(outbox.state, "running"), lt(outbox.leaseUntil, sql`now()`)),
    ),
  );
  const taken = await hub.db
    .update(outbox)
    .set({
      state: "running",
      attempts: sql`${outbox.attempts} + 1`,
      leaseUntil: sql`now() + ${sql.raw(`interval '${LEASE}'`)}`,
    })
    .where(
      inArray(
        outbox.id,
        hub.db
          .select({ id: outbox.id })
          .from(outbox)
          .where(due)
          .orderBy(outbox.runAt)
          .limit(limit)
          .for("update", { skipLocked: true }),
      ),
    )
    .returning();
  await Promise.all(
    taken.map(async (effect) => {
      // Only the lease this run took may settle it.
      const mine = and(
        eq(outbox.organizationId, effect.organizationId),
        eq(outbox.state, "running"),
        eq(outbox.id, effect.id),
        eq(outbox.attempts, effect.attempts),
      );
      try {
        await effects[effect.kind]!(hub, effect);
        await hub.db
          .update(outbox)
          .set({ state: "done", error: null, leaseUntil: null })
          .where(mine);
      } catch (error) {
        const message = rootCause(error).message.slice(0, 2000);
        const wait = Math.max(
          backoff(effect.attempts),
          (error as { retryAfter?: number } | null)?.retryAfter ?? 0,
        );
        const over = error instanceof PermanentError || effect.attempts >= MAX_ATTEMPTS;
        logError(error, {
          effect: effect.kind,
          id: effect.id,
          attempts: effect.attempts,
          final: over,
        });
        await hub.db
          .update(outbox)
          .set({
            state: over ? "failed" : "queued",
            error: message,
            leaseUntil: null,
            runAt: over ? sql`now()` : sql`now() + make_interval(secs => ${wait})`,
          })
          .where(mine);
      }
    }),
  );
  return taken.length;
}
