import { and, asc, eq, gt, isNull, or, sql } from "drizzle-orm";
import { organizationRole } from "@lictory/shift-contracts";
import { member, user } from "../db/auth-schema.ts";
import { apiToken, signInProvider } from "../db/schema.ts";
import { can, loadPerson, type Person, type Principal } from "../domain/access.ts";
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
  if (headers.has("authorization")) throw signIn();
  const session = await auth.api.getSession({ headers });
  if (!session) throw signIn();
  // A cookie travels with any request a browser makes, so writes must come from our own pages.
  if (
    !["GET", "HEAD"].includes(method) &&
    headers.get("origin") !== new URL(hub.config.SHIFT_URL).origin
  )
    throw new ShiftError("forbidden", `Requests must come from ${hub.config.SHIFT_URL}.`);
  const person = await sessionPerson(
    hub,
    session.user.id,
    session.session.activeOrganizationId,
    headers.get("x-shift-organization"),
  );
  if (!person)
    throw new ShiftError("forbidden", "Ask an administrator to invite you to this organization.");
  return person;
}

// Password sessions may switch between memberships. Default to the oldest membership that accepts
// this sign-in method so an SSO-only tenant cannot lock someone out of another organization.
export async function sessionPerson(
  hub: Hub,
  userId: string,
  bound?: string | null,
  wanted?: string | null,
) {
  const memberships = await hub.db
    .select({
      organizationId: member.organizationId,
      role: member.role,
      name: user.name,
      enforced: sql<boolean>`coalesce((${signInProvider.settings}->>'enforce')::boolean,false)`,
    })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .leftJoin(signInProvider, eq(signInProvider.organizationId, member.organizationId))
    .where(
      and(
        eq(member.userId, userId),
        bound ? eq(member.organizationId, bound) : undefined,
        wanted ? eq(member.organizationId, wanted) : undefined,
      ),
    )
    .orderBy(asc(member.createdAt));
  for (const row of memberships) {
    const person: Person = {
      kind: "person",
      userId,
      organizationId: row.organizationId,
      name: row.name,
      role: organizationRole.parse(row.role),
      token: null,
      federated: !!bound,
    };
    if (bound || !row.enforced || can(person, "manageOwners")) return person;
  }
  if (memberships.length)
    throw new ShiftError("forbidden", "Use single sign-on for this organization.");
  return null;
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
      .where(and(eq(apiToken.organizationId, row.organizationId), eq(apiToken.id, row.id)));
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
