import { and, asc, eq, gt, isNull, or, sql } from "drizzle-orm";
import { member, user } from "../db/auth-schema.ts";
import { apiToken } from "../db/schema.ts";
import { can, loadPerson, type Person, type Principal } from "../domain/access.ts";
import { hash, ShiftError, type Hub } from "../domain/core.ts";
import { organizationRules, signOnProblem } from "../domain/settings.ts";
import type { Auth } from "./auth.ts";

const signIn = () => new ShiftError("unauthenticated", "Sign in to continue.");
const DAY = 86_400_000;
/**
 * The longest a sign-in through the directory counts. Roles come with it, so this is also how long
 * somebody keeps a role after they left the group that gave it.
 */
export const SSO_HOURS = 12;

/** Who makes this request, from their session or API token. */
export async function principalOf(
  hub: Hub,
  auth: Auth,
  headers: Headers,
  method: string,
): Promise<Principal> {
  const bearer = headers.get("authorization")?.match(/^Bearer (shift_\S+)$/)?.[1];
  if (bearer) return tokenPrincipal(hub, bearer);
  if (headers.has("authorization")) throw signIn();
  const current = await auth.api.getSession({ headers });
  if (!current) throw signIn();
  // A cookie travels with any request a browser makes, so writes must come from our own pages.
  if (
    !["GET", "HEAD"].includes(method) &&
    headers.get("origin") !== new URL(hub.config.SHIFT_URL).origin
  )
    throw new ShiftError("forbidden", `Requests must come from ${hub.config.SHIFT_URL}.`);
  return sessionPerson(hub, current.session);
}

export type Session = {
  userId: string;
  createdAt: Date;
  /** Set by single sign-on, for the organization whose provider vouched. */
  activeOrganizationId?: string | null;
};
/** The member behind a session, as long as the organization accepts how and when they signed in. */
export async function sessionPerson(hub: Hub, session: Session): Promise<Person> {
  const bound = session.activeOrganizationId;
  const [row] = await hub.db
    .select({ organizationId: member.organizationId, secondFactor: user.twoFactorEnabled })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(
      and(eq(member.userId, session.userId), bound ? eq(member.organizationId, bound) : undefined),
    )
    .orderBy(asc(member.createdAt))
    .limit(1);
  const person = row && (await loadPerson(hub.db, row.organizationId, session.userId));
  if (!person)
    throw new ShiftError("forbidden", "Ask an administrator to invite you to this organization.");
  const rules = await organizationRules(hub.db, person.organizationId);
  const hours = bound ? Math.min(rules.sessionHours, SSO_HOURS) : rules.sessionHours;
  if (session.createdAt.getTime() + hours * 3_600_000 < Date.now()) throw signIn();
  if (bound) return { ...person, federated: true };
  // The provider can be down or set up wrong, so owners keep a way in.
  if (rules.enforced && !can(person, "manageOwners"))
    throw new ShiftError("forbidden", "Use single sign-on for this organization.");
  if (rules.requireSecondFactor && can(person, "manageMembers") && !row.secondFactor)
    throw new ShiftError("second_factor", "Set up a second factor to continue.");
  return person;
}

/** When a token stops working: at its own end, or when the organization's longest life is over. */
export const tokenEnd = (row: { createdAt: Date; expiresAt: Date | null }, maxDays: number) =>
  new Date(Math.min(row.expiresAt?.getTime() ?? Infinity, row.createdAt.getTime() + maxDays * DAY));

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
  const rules = row && (await organizationRules(hub.db, row.organizationId));
  if (!row || tokenEnd(row, rules!.tokenMaxDays).getTime() < Date.now())
    throw new ShiftError(
      "unauthenticated",
      "This token is not valid. It may have expired or been revoked.",
    );
  const person = row.userId ? await loadPerson(hub.db, row.organizationId, row.userId) : null;
  if (row.userId) {
    if (!person)
      throw new ShiftError("unauthenticated", "This token's owner is no longer a member.");
    const problem = await signOnProblem(hub.db, row.organizationId, row.userId, rules);
    if (problem) throw new ShiftError("unauthenticated", `This token is paused. ${problem}`);
  }
  if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > 60_000)
    await hub.db
      .update(apiToken)
      .set({ lastUsedAt: sql`now()` })
      .where(and(eq(apiToken.organizationId, row.organizationId), eq(apiToken.id, row.id)));
  if (row.scopes.includes("config:write") && (!person || !can(person, "manageOwners")))
    throw new ShiftError("forbidden", "Only an owner can configure Shift with a token.");
  const token = { id: row.id, scopes: row.scopes, projectIds: row.projectIds };
  return person
    ? { ...person, token }
    : {
        kind: "service",
        organizationId: row.organizationId,
        name: row.name,
        token: { ...token, projectIds: row.projectIds ?? [] },
      };
}
