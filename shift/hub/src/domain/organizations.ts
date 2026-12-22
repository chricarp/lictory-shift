import { createHmac } from "node:crypto";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import {
  organizationCapabilities,
  organizationGrants,
  organizationRole,
  type OrganizationRole,
  type inviteInput,
  type setupInput,
  type resetPasswordInput,
  type acceptInvitationInput,
} from "@lictory/shift-contracts";
import { and, eq, gt, inArray, isNull, isNotNull, ne, or, sql } from "drizzle-orm";
import type { z } from "zod";
import { account, member, organization, session, user } from "../db/auth-schema.ts";
import type { Executor } from "../db/client.ts";
import {
  accessLink,
  apiToken,
  federatedIdentity,
  pool,
  project,
  projectMember,
  schedule,
  setupComplete,
  signInProvider,
} from "../db/schema.ts";
import { actor, can, loadPerson, refresh, requireCan, type Principal } from "./access.ts";
import {
  hash,
  newId,
  newSecret,
  notFound,
  sameHash,
  ShiftError,
  write,
  type Actor,
  type Hub,
  type Write,
} from "./core.ts";
import { bundleIn } from "./releases.ts";
import packageInfo from "../../package.json" with { type: "json" };

/** Creates an organization with its owner and the pool that work runs in by default. */
export async function createOrganization(
  w: Write,
  input: { name: string; slug: string; ownerUserId: string },
  by: Actor,
): Promise<void> {
  await w.tx
    .insert(organization)
    .values({ id: w.organizationId, name: input.name, slug: input.slug, createdAt: new Date() });
  await w.tx.insert(member).values({
    id: newId("mem"),
    organizationId: w.organizationId,
    userId: input.ownerUserId,
    role: "owner",
    createdAt: new Date(),
  });
  await w.tx.insert(pool).values({
    id: newId("pool"),
    organizationId: w.organizationId,
    name: "Default",
    isDefault: true,
  });
  await w.audit(by, "organization.create", {
    kind: "organization",
    id: w.organizationId,
    name: input.name,
  });
}

export const ownerRole = (role: OrganizationRole) =>
  organizationGrants[role].includes("manageOwners");

export function requireSession(p: Principal) {
  if (p.kind !== "person" || p.token)
    throw new ShiftError("forbidden", "Sign in through the console.");
  return p;
}

export async function needsSetup(db: Executor) {
  const [result] = await db.select({ id: organization.id }).from(organization).limit(1);
  if (result) return false;
  return !(await db.select().from(setupComplete).limit(1)).length;
}

export async function instance(hub: Hub) {
  // Only names and IDs of public sign-in choices are published.
  const providers = await hub.db
    .select({ id: organization.id, name: organization.name })
    .from(signInProvider)
    .innerJoin(organization, eq(organization.id, signInProvider.organizationId));
  return {
    name: "Lictory Shift",
    version: packageInfo.version,
    needsSetup: await needsSetup(hub.db),
    signIn: { password: true, signup: hub.config.SHIFT_SIGNUP, oidc: providers },
  };
}

// The same link works on all replicas until the singleton insert commits, including across restarts.
const bootstrap = (hub: Hub) =>
  hub.config.SHIFT_SETUP_TOKEN ??
  createHmac("sha256", hub.config.SHIFT_SECRET).update("shift/setup/v1").digest("base64url");
const link = (hub: Hub, path: string, token: string) =>
  new URL(`/${path}#token=${encodeURIComponent(token)}`, hub.config.SHIFT_URL).href;
export async function setupLink(hub: Hub) {
  if (hub.config.SHIFT_SETUP_TOKEN || !(await needsSetup(hub.db))) return null;
  return link(hub, "setup", bootstrap(hub));
}

export async function newUser(w: Write, email: string, name: string, passwordHash?: string) {
  const id = newId("usr");
  const [created] = await w.tx
    .insert(user)
    .values({ id, email, name, emailVerified: true })
    .onConflictDoNothing()
    .returning();
  if (!created) throw new ShiftError("conflict", "An account exists. Sign in and try again.");
  if (passwordHash)
    await w.tx.insert(account).values({
      id: newId("acct"),
      accountId: id,
      userId: id,
      providerId: "credential",
      password: passwordHash,
    });
  return created;
}

export async function setup(hub: Hub, input: z.infer<typeof setupInput>) {
  if (!sameHash(hash(input.token), hash(bootstrap(hub)))) throw invalidLink();
  const password = await hashPassword(input.password);
  return write(hub, newId("org"), async (w) => {
    if (
      !(await needsSetup(w.tx)) ||
      !(await w.tx.insert(setupComplete).values({ id: true }).onConflictDoNothing().returning())
        .length
    )
      throw new ShiftError("conflict", "Setup is complete. Sign in.");
    const person = await newUser(w, input.email, input.name, password);
    await createOrganization(
      w,
      { name: input.organization, slug: w.organizationId, ownerUserId: person.id },
      { kind: "person", id: person.id, name: person.name },
    );
    await w.notify("settings", w.organizationId);
    return { organizationId: w.organizationId };
  });
}

export async function me(hub: Hub, p: Principal) {
  const person = requireSession(p);
  const memberships = await hub.db
    .select({ id: organization.id, name: organization.name, role: member.role })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .where(
      and(
        eq(member.userId, person.userId),
        person.federated ? eq(member.organizationId, p.organizationId) : undefined,
      ),
    )
    .orderBy(member.createdAt);
  const current = memberships.find((m) => m.id === person.organizationId);
  const [profile] = await hub.db
    .select({ id: user.id, name: user.name, email: user.email })
    .from(user)
    .where(eq(user.id, person.userId));
  if (!profile || !current) throw notFound("membership");
  return {
    person: profile,
    organization: current,
    capabilities: organizationCapabilities.filter((c) => can(p, c)),
    memberships,
    /** Null in a checkout. */
    version: bundleIn(hub.config.SHIFT_NODE_BUNDLE)?.version ?? null,
  };
}

// Serialize all membership changes, including approvals of outstanding links and JIT, before refresh.
// Otherwise two owners can both see the other owner and remove each other.
export async function lockOrganization(w: Write) {
  const [row] = await w.tx
    .select({ id: organization.id })
    .from(organization)
    .where(eq(organization.id, w.organizationId))
    .for("no key update");
  if (!row) throw notFound("organization");
}
async function manager(w: Write, p: Principal, role?: OrganizationRole) {
  await lockOrganization(w);
  const by = requireSession(await refresh(w.tx, p));
  requireCan(by, "manageMembers");
  if (role && ownerRole(role)) requireCan(by, "manageOwners");
  return by;
}

const membership = (organizationId: string, userId: string) =>
  and(eq(member.organizationId, organizationId), eq(member.userId, userId));
const memberQuery = (db: Executor) =>
  db
    .select({
      id: user.id,
      name: user.name,
      email: user.email,
      role: member.role,
      joinedAt: member.createdAt,
      membershipId: member.id,
    })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId));
export async function members(hub: Hub, p: Principal) {
  requireCan(p, "manageMembers");
  return memberQuery(hub.db).where(eq(member.organizationId, p.organizationId)).orderBy(user.name);
}
async function target(w: Write, userId: string, by: Principal) {
  const [person] = await memberQuery(w.tx)
    .where(membership(w.organizationId, userId))
    .for("update", { of: member });
  if (!person) throw notFound("member");
  const role = organizationRole.parse(person.role);
  if (ownerRole(role)) requireCan(by, "manageOwners");
  return { ...person, role };
}

export function changeMember(
  hub: Hub,
  p: Principal,
  userId: string,
  role: OrganizationRole | null,
) {
  return write(hub, p.organizationId, async (w) => {
    const by = await manager(w, p, role ?? undefined);
    const person = await target(w, userId, by);
    if (person.role === role) return;
    if (ownerRole(person.role)) {
      const [provider] = await w.tx
        .select()
        .from(signInProvider)
        .where(eq(signInProvider.organizationId, w.organizationId));
      if (provider?.settings.enforce) await requireRecoveryOwner(w, userId);
      const others = await w.tx
        .select({ role: member.role })
        .from(member)
        .where(and(eq(member.organizationId, w.organizationId), ne(member.userId, userId)));
      if (!others.some((r) => ownerRole(organizationRole.parse(r.role))))
        throw new ShiftError("conflict", "Make another member an owner first.");
    }
    const org = w.organizationId;
    // A departed or demoted administrator must not leave live grants or recovery links behind.
    await w.tx
      .delete(accessLink)
      .where(
        and(
          eq(accessLink.organizationId, org),
          or(eq(accessLink.createdBy, userId), eq(accessLink.email, person.email)),
        ),
      );
    if (role) {
      await w.tx.update(member).set({ role }).where(membership(org, userId));
      await w.tx
        .update(federatedIdentity)
        .set({ managedRole: false })
        .where(
          and(eq(federatedIdentity.organizationId, org), eq(federatedIdentity.userId, userId)),
        );
    } else {
      await w.tx.delete(member).where(membership(org, userId));
      await w.tx
        .insert(federatedIdentity)
        .values({ organizationId: org, userId, blocked: true })
        .onConflictDoUpdate({
          target: [federatedIdentity.organizationId, federatedIdentity.userId],
          set: { blocked: true },
        });
      await w.tx
        .update(apiToken)
        .set({ revokedAt: sql`now()` })
        .where(
          and(
            eq(apiToken.organizationId, org),
            eq(apiToken.userId, userId),
            isNull(apiToken.revokedAt),
          ),
        );
      await w.tx
        .delete(projectMember)
        .where(
          and(
            eq(projectMember.userId, userId),
            inArray(
              projectMember.projectId,
              w.tx.select({ id: project.id }).from(project).where(eq(project.organizationId, org)),
            ),
          ),
        );
      await w.tx
        .update(schedule)
        .set({ enabled: false, nextRunAt: null })
        .where(and(eq(schedule.organizationId, org), eq(schedule.ownerUserId, userId)));
      await w.tx
        .delete(session)
        .where(
          and(
            eq(session.userId, userId),
            or(
              eq(session.activeOrganizationId, org),
              and(
                isNull(session.activeOrganizationId),
                sql`not exists (select 1 from ${member} where user_id = ${userId})`,
              ),
            ),
          ),
        );
    }
    await w.audit(
      actor(by),
      role ? "member.role" : "member.remove",
      { kind: "person", id: userId, name: person.name },
      { previous: person.role, role },
    );
    await w.notify("settings", userId);
  });
}

const invalidLink = () =>
  new ShiftError("invalid", "This link is invalid or expired. Ask for a new one.");
const credential = (userId: string) =>
  and(
    eq(account.userId, userId),
    eq(account.providerId, "credential"),
    eq(account.accountId, userId),
  );
const links = (org: string) =>
  and(
    eq(accessLink.organizationId, org),
    isNull(accessLink.membershipId),
    gt(accessLink.expiresAt, sql`now()`),
  );
export async function invitations(hub: Hub, p: Principal) {
  requireCan(p, "manageMembers");
  return hub.db
    .select({
      id: accessLink.id,
      email: accessLink.email,
      role: accessLink.role,
      expiresAt: accessLink.expiresAt,
      createdBy: accessLink.createdBy,
    })
    .from(accessLink)
    .where(links(p.organizationId));
}

export function cancelInvitation(hub: Hub, p: Principal, id: string) {
  return write(hub, p.organizationId, async (w) => {
    const by = await manager(w, p);
    const [row] = await w.tx
      .delete(accessLink)
      .where(and(links(p.organizationId), eq(accessLink.id, id)))
      .returning();
    if (!row) throw notFound("invitation");
    if (ownerRole(row.role)) requireCan(by, "manageOwners");
    await w.audit(actor(by), "invitation.cancel", { kind: "invitation", id });
    await w.notify("settings", id);
  });
}

async function issue(
  w: Write,
  hub: Hub,
  by: Principal,
  email: string,
  role: OrganizationRole,
  membershipId: string | null,
) {
  const organizationId = w.organizationId;
  const token = organizationId + "." + newSecret(membershipId ? "reset" : "invite");
  const id = newId("link");
  const old = await w.tx
    .delete(accessLink)
    .where(
      and(
        eq(accessLink.organizationId, organizationId),
        eq(accessLink.email, email),
        membershipId ? isNotNull(accessLink.membershipId) : isNull(accessLink.membershipId),
      ),
    )
    .returning();
  if (old.some((row) => ownerRole(row.role))) requireCan(by, "manageOwners");
  const [row] = await w.tx
    .insert(accessLink)
    .values({
      id,
      organizationId,
      email,
      role,
      membershipId,
      hash: hash(token),
      createdBy: requireSession(by).userId,
      expiresAt: membershipId ? sql`now() + interval '30 minutes'` : sql`now() + interval '7 days'`,
    })
    .returning();
  await w.audit(
    actor(by),
    membershipId ? "password.request" : "invitation.create",
    { kind: membershipId ? "reset" : "invitation", id, name: email },
    { role },
  );
  await w.notify("settings", id);
  return {
    id,
    link: link(hub, membershipId ? "reset-password" : "invite", token),
    expiresAt: row!.expiresAt,
  };
}

export function invite(hub: Hub, p: Principal, input: z.infer<typeof inviteInput>) {
  return write(hub, p.organizationId, async (w) => {
    const by = await manager(w, p, input.role);
    if (
      (
        await memberQuery(w.tx).where(
          and(eq(member.organizationId, p.organizationId), eq(user.email, input.email)),
        )
      ).length
    )
      throw new ShiftError("conflict", "This person is already a member. Edit their role instead.");
    return issue(w, hub, by, input.email, input.role, null);
  });
}

// Authenticate before taking the organization lock. The transaction rechecks the grant on delete.
async function linkOrganization(hub: Hub, token: string) {
  const org = token.slice(0, token.lastIndexOf("."));
  const [found] = await hub.db
    .select({ id: accessLink.organizationId })
    .from(accessLink)
    .where(and(eq(accessLink.organizationId, org), eq(accessLink.hash, hash(token))));
  if (!found) throw invalidLink();
  return found.id;
}

export async function invitationAvailable(hub: Hub, token: string) {
  const org = token.slice(0, token.lastIndexOf("."));
  const [row] = await hub.db
    .select({ createdBy: accessLink.createdBy, role: accessLink.role })
    .from(accessLink)
    .where(
      and(
        eq(accessLink.organizationId, org),
        eq(accessLink.hash, hash(token)),
        gt(accessLink.expiresAt, sql`now()`),
        isNull(accessLink.membershipId),
      ),
    );
  if (!row) return false;
  const by = await loadPerson(hub.db, org, row.createdBy);
  return !!by && can(by, "manageMembers") && (!ownerRole(row.role) || can(by, "manageOwners"));
}

async function consume(w: Write, token: string, reset: boolean) {
  await lockOrganization(w);
  const [row] = await w.tx
    .delete(accessLink)
    .where(
      and(
        eq(accessLink.organizationId, w.organizationId),
        eq(accessLink.hash, hash(token)),
        gt(accessLink.expiresAt, sql`now()`),
        reset ? isNotNull(accessLink.membershipId) : isNull(accessLink.membershipId),
      ),
    )
    .returning();
  if (!row) throw invalidLink();
  const by = await loadPerson(w.tx, w.organizationId, row.createdBy, true);
  if (!by || !can(by, "manageMembers") || (ownerRole(row.role) && !can(by, "manageOwners")))
    throw invalidLink();
  return { row, by };
}

export async function consumeInvitation(w: Write, token: string, email: string) {
  const { row } = await consume(w, token, false);
  if (row.email !== email) throw invalidLink();
  return row;
}

export async function acceptInvitation(
  hub: Hub,
  input: z.infer<typeof acceptInvitationInput>,
  signedInId?: string,
) {
  const org = await linkOrganization(hub, input.token);
  return write(hub, org, async (w) => {
    const row = await consumeInvitation(w, input.token, input.email);
    const [existing] = await w.tx
      .select()
      .from(user)
      .where(eq(user.email, row.email))
      .for("update");
    let person: typeof user.$inferSelect;
    if (existing) {
      if (existing.id !== signedInId) {
        const [local] = await w.tx.select().from(account).where(credential(existing.id));
        if (
          !input.password ||
          !local?.password ||
          !(await verifyPassword({ hash: local.password, password: input.password }))
        )
          throw new ShiftError(
            "unauthenticated",
            "Sign in with the invited account and open this link again.",
          );
      }
      if (await loadPerson(w.tx, org, existing.id))
        throw new ShiftError("conflict", "Already a member. Sign in.");
      await w.tx.update(user).set({ emailVerified: true }).where(eq(user.id, existing.id));
      person = existing;
    } else {
      if (!input.name || !input.password)
        throw new ShiftError("invalid", "Enter your name and a password to join.");
      person = await newUser(w, row.email, input.name, await hashPassword(input.password));
    }
    await w.tx.insert(member).values({
      organizationId: org,
      id: newId("mem"),
      role: row.role,
      userId: person.id,
      createdAt: new Date(),
    });
    await w.tx
      .update(federatedIdentity)
      .set({ blocked: false, managedRole: false })
      .where(
        and(eq(federatedIdentity.organizationId, org), eq(federatedIdentity.userId, person.id)),
      );
    await w.audit(
      { kind: "person", id: person.id, name: person.name },
      "invitation.accept",
      { kind: "invitation", id: row.id },
      { role: row.role },
    );
    await w.notify("settings", person.id);
    return { organizationId: org };
  });
}

// A local password controls all memberships. One tenant cannot reset a shared account.
async function resettable(w: Write, userId: string) {
  await w.tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for("update");
  const [another] = await w.tx
    .select({ id: member.id })
    .from(member)
    .where(and(eq(member.userId, userId), ne(member.organizationId, w.organizationId)))
    .limit(1);
  const [local] = await w.tx.select({ id: account.id }).from(account).where(credential(userId));
  if (another || !local)
    throw new ShiftError(
      "forbidden",
      "Only a local account with one organization can use this reset link.",
    );
}

export function requestReset(hub: Hub, p: Principal, userId: string) {
  return write(hub, p.organizationId, async (w) => {
    const by = await manager(w, p);
    const person = await target(w, userId, by);
    await resettable(w, userId);
    return issue(w, hub, by, person.email, person.role, person.membershipId);
  });
}

export async function resetPassword(hub: Hub, input: z.infer<typeof resetPasswordInput>) {
  const org = await linkOrganization(hub, input.token);
  return write(hub, org, async (w) => {
    const { row, by } = await consume(w, input.token, true);
    const [person] = await memberQuery(w.tx).where(
      and(eq(member.organizationId, org), eq(member.id, row.membershipId!)),
    );
    if (!person || person.email !== row.email || person.role !== row.role) throw invalidLink();
    await resettable(w, person.id);
    await w.tx
      .update(account)
      .set({ password: await hashPassword(input.password) })
      .where(credential(person.id));
    await w.tx.delete(session).where(eq(session.userId, person.id));
    await w.audit(actor(by), "password.reset", {
      kind: "person",
      id: person.id,
      name: person.name,
    });
    await w.notify("settings", person.id);
  });
}

export async function requireRecoveryOwner(w: Write, except?: string) {
  const local = await w.tx
    .select({ role: member.role })
    .from(member)
    .innerJoin(
      account,
      and(
        eq(account.userId, member.userId),
        eq(account.providerId, "credential"),
        isNotNull(account.password),
      ),
    )
    .where(
      and(
        eq(member.organizationId, w.organizationId),
        except ? ne(member.userId, except) : undefined,
      ),
    );
  if (!local.some((row) => ownerRole(organizationRole.parse(row.role))))
    throw new ShiftError("conflict", "Keep at least one owner who can sign in with a password.");
}
