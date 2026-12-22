import { and, asc, eq, gt, isNull, or, sql } from "drizzle-orm";
import { member } from "../db/auth-schema.ts";
import { apiToken } from "../db/schema.ts";
import { loadPerson, type Principal } from "../domain/access.ts";
import { hash, ShiftError, type Hub } from "../domain/core.ts";
import type { Auth } from "./auth.ts";

const signIn = () => new ShiftError("unauthenticated", "Sign in to continue.");

/** Who makes this request. The organization a client names counts only when the person belongs to it. */
export async function principalOf(
  hub: Hub,
  auth: Auth,
  headers: Headers,
  method: string,
): Promise<Principal> {
  const bearer = headers.get("authorization")?.match(/^Bearer (shift_\S+)$/)?.[1];
  if (bearer) return tokenPrincipal(hub, bearer);
  const session = await auth.api.getSession({ headers });
  if (!session) throw signIn();
  // A cookie travels with any request a browser makes, so writes must come from our own pages.
  if (
    !["GET", "HEAD"].includes(method) &&
    headers.get("origin") !== new URL(hub.config.SHIFT_URL).origin
  )
    throw new ShiftError("forbidden", `Requests must come from ${hub.config.SHIFT_URL}.`);
  const wanted = headers.get("x-shift-organization");
  const [found] = await hub.db
    .select({ id: member.organizationId })
    .from(member)
    .where(
      and(
        eq(member.userId, session.user.id),
        wanted ? eq(member.organizationId, wanted) : undefined,
      ),
    )
    .orderBy(asc(member.createdAt))
    .limit(1);
  const person = found && (await loadPerson(hub.db, found.id, session.user.id));
  if (!person)
    throw new ShiftError(
      "forbidden",
      "You are not a member of an organization here. Ask an administrator to invite you.",
    );
  return person;
}

async function tokenPrincipal(hub: Hub, value: string): Promise<Principal> {
  const [row] = await hub.db
    .select()
    .from(apiToken)
    .where(
      and(
        eq(apiToken.hash, hash(value)),
        isNull(apiToken.revokedAt),
        or(isNull(apiToken.expiresAt), gt(apiToken.expiresAt, sql`now()`)),
      ),
    );
  if (!row)
    throw new ShiftError(
      "unauthenticated",
      "This token is not valid. It may have expired or been revoked.",
    );
  if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > 60_000)
    await hub.db
      .update(apiToken)
      .set({ lastUsedAt: sql`now()` })
      .where(eq(apiToken.id, row.id));
  const token = { id: row.id, scopes: row.scopes, projectIds: row.projectIds };
  if (!row.userId)
    return {
      kind: "service",
      organizationId: row.organizationId,
      name: row.name,
      token: { ...token, projectIds: row.projectIds ?? [] },
    };
  const person = await loadPerson(hub.db, row.organizationId, row.userId);
  if (!person) throw new ShiftError("unauthenticated", "This token's owner is no longer a member.");
  return { ...person, token };
}
