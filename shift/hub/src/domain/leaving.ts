import { and, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import type { Executor } from "../db/client.ts";
import { apiToken, trigger } from "../db/schema.ts";
import type { Write } from "./core.ts";

// Secrets somebody made for others to use. They act for the organization and not for the person, so
// they outlive the person's own access, and the person may have kept a copy.

/** What somebody's secrets still open, by the person who made them. */
export async function secretsMadeBy(tx: Executor, organizationId: string, userIds: string[]) {
  const made = new Map<string, { kind: "token" | "trigger"; id: string; name: string }[]>();
  if (!userIds.length) return made;
  const [tokens, triggers] = [
    await tx
      .select({ by: apiToken.createdBy, id: apiToken.id, name: apiToken.name })
      .from(apiToken)
      .where(
        and(
          eq(apiToken.organizationId, organizationId),
          isNull(apiToken.userId),
          inArray(apiToken.createdBy, userIds),
          isNull(apiToken.revokedAt),
          or(isNull(apiToken.expiresAt), gt(apiToken.expiresAt, sql`now()`)),
        ),
      )
      .orderBy(apiToken.name),
    await tx
      .select({ by: trigger.secretBy, id: trigger.id, name: trigger.name })
      .from(trigger)
      .where(
        and(
          eq(trigger.organizationId, organizationId),
          inArray(trigger.secretBy, userIds),
          eq(trigger.enabled, true),
        ),
      )
      .orderBy(trigger.name),
  ];
  const add = (kind: "token" | "trigger", rows: typeof tokens) => {
    for (const { by, id, name } of rows)
      made.set(by!, [...(made.get(by!) ?? []), { kind, id, name }]);
  };
  add("token", tokens);
  add("trigger", triggers);
  return made;
}

/** Ends them, or makes `keptBy` answer for them. Returns what the audit log says about it. */
export async function settleSecrets(w: Write, userId: string, keptBy: string | null) {
  const { tx, organizationId } = w;
  const found = (await secretsMadeBy(tx, organizationId, [userId])).get(userId) ?? [];
  const ids = (kind: string) => found.filter((f) => f.kind === kind).map((f) => f.id);
  const [tokens, triggers] = [ids("token"), ids("trigger")];
  if (tokens.length)
    await tx
      .update(apiToken)
      .set(keptBy ? { createdBy: keptBy } : { revokedAt: sql`now()` })
      .where(and(eq(apiToken.organizationId, organizationId), inArray(apiToken.id, tokens)));
  if (triggers.length)
    await tx
      .update(trigger)
      // Without its secret, turning it on again asks for a new one.
      .set(keptBy ? { secretBy: keptBy } : { enabled: false, secretHash: "" })
      .where(and(eq(trigger.organizationId, organizationId), inArray(trigger.id, triggers)));
  return names(found);
}
export const names = (found: readonly { kind: string; name: string }[]) =>
  found.map(({ kind, name }) => `${kind} ${name}`);
