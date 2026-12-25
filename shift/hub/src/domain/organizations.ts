import { deleteSecret } from "./secrets.ts";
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
import { account, member, organization, session, twoFactor, user } from "../db/auth-schema.ts";
import type { Executor } from "../db/client.ts";
import {
  accessLink,
  apiToken,
  federatedIdentity,
  notification,
  pool,
  project,
  projectMember,
  schedule,
  setupComplete,
  signInProvider,
} from "../db/schema.ts";
import {
  actor,
  can,
  loadPerson,
  readableProjects,
  refresh,
  requireCan,
  type Principal,
} from "./access.ts";
import {
  hash,
  logError,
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
import { names, openJobsOf, secretsMadeBy, settleSecrets, stopJobsOf } from "./leaving.ts";
import { dropOwnConnections } from "./models.ts";
import { ownerLeft } from "./schedules.ts";
import { prepareTrial } from "./trial.ts";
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
    /** Lictory's desktop app tells its servers apart by this. */
    product: "shift" as const,
    name: "Lictory Shift",
    version: packageInfo.version,
    /** The only address it takes a change from. */
    origin: new URL(hub.config.SHIFT_URL).origin,
    needsSetup: await needsSetup(hub.db),
    signIn: { password: true, oidc: providers },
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
  const made = await write(hub, newId("org"), async (w) => {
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
    return { organizationId: w.organizationId, userId: person.id };
  });
  const owner = await loadPerson(hub.db, made.organizationId, made.userId);
  await prepareTrial(hub, owner!).catch((error: unknown) => logError(error, { task: "trial" }));
  return { organizationId: made.organizationId };
}

export async function me(hub: Hub, p: Principal) {
  const person = requireSession(p);
  const [row] = await hub.db
    .select({
      person: {
        id: user.id,
        name: user.name,
        email: user.email,
        secondFactor: sql<boolean>`coalesce(${user.twoFactorEnabled}, false)`,
      },
      organization: { id: organization.id, name: organization.name, role: member.role },
    })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .where(membership(p.organizationId, person.userId));
  if (!row) throw notFound("membership");
  return {
    ...row,
    /** Signed in through the organization's identity provider. */
    federated: !!person.federated,
    capabilities: organizationCapabilities.filter((c) => can(p, c)),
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
      signedInAt: member.signedInAt,
      secondFactor: sql<boolean>`coalesce(${user.twoFactorEnabled}, false)`,
      readsAudit: member.readsAudit,
      membershipId: member.id,
      organizationId: member.organizationId,
    })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId));
export async function members(hub: Hub, p: Principal) {
  requireCan(p, "manageMembers");
  const rows = await memberQuery(hub.db)
    .where(eq(member.organizationId, p.organizationId))
    .orderBy(user.name);
  const ids = rows.map((r) => r.id);
  const [made, open, added] = await Promise.all([
    secretsMadeBy(hub.db, p.organizationId, ids),
    openJobsOf(hub.db, p.organizationId, ids),
    hub.db
      .select({
        userId: projectMember.userId,
        id: project.id,
        name: project.name,
        role: projectMember.role,
      })
      .from(projectMember)
      .innerJoin(project, eq(project.id, projectMember.projectId))
      .where(and(readableProjects(p), isNull(project.archivedAt)))
      .orderBy(project.name),
  ]);
  const seats = Map.groupBy(added, (a) => a.userId);
  /**
   * `made`: secrets that go on working without them. `openJobs`: what stops with them. `projects`:
   * where somebody added them by name, among those the reader may see.
   */
  return rows.map((row) => ({
    ...row,
    made: made.get(row.id) ?? [],
    openJobs: open.get(row.id) ?? 0,
    projects: (seats.get(row.id) ?? []).map(({ id, name, role }) => ({ id, name, role })),
  }));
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

/** Refuses to take the last owner's seat, or the last one that can sign in without the provider. */
async function keepOwner(w: Write, userId: string) {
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
/** A departed or demoted administrator must not leave live grants or recovery links behind. */
const dropLinks = (w: Write, person: { id: string; email: string }) =>
  w.tx
    .delete(accessLink)
    .where(
      and(
        eq(accessLink.organizationId, w.organizationId),
        or(eq(accessLink.createdBy, person.id), eq(accessLink.email, person.email)),
      ),
    );

export function changeMember(
  hub: Hub,
  p: Principal,
  userId: string,
  role: OrganizationRole | null,
  keepSecrets = false,
) {
  return write(hub, p.organizationId, async (w) => {
    const by = await manager(w, p, role ?? undefined);
    const person = await target(w, userId, by);
    if (person.role === role) return;
    if (role === null)
      return removeMember(w, person, actor(by), { keptBy: keepSecrets ? by.userId : null });
    if (ownerRole(person.role)) await keepOwner(w, userId);
    await dropLinks(w, person);
    await w.tx.update(member).set({ role }).where(membership(w.organizationId, userId));
    await w.tx
      .update(federatedIdentity)
      .set({ managedRole: false })
      .where(identity(w.organizationId, userId));
    await w.audit(
      actor(by),
      "member.role",
      { kind: "person", id: userId, name: person.name },
      { previous: person.role, role },
    );
    await w.notify("settings", userId);
  });
}
/** Lets somebody read the audit log who runs nothing here, such as an auditor. */
export function setAuditReader(hub: Hub, p: Principal, userId: string, readsAudit: boolean) {
  return write(hub, p.organizationId, async (w) => {
    const by = await manager(w, p);
    const person = await target(w, userId, by);
    if (person.readsAudit === readsAudit) return;
    await w.tx.update(member).set({ readsAudit }).where(membership(w.organizationId, userId));
    await w.audit(
      actor(by),
      "member.audit",
      { kind: "person", id: userId, name: person.name },
      { readsAudit },
    );
    await w.notify("settings", userId);
  });
}
const identity = (organizationId: string, userId: string) =>
  and(eq(federatedIdentity.organizationId, organizationId), eq(federatedIdentity.userId, userId));

/**
 * Ends everything somebody holds here. The caller locked the organization and decided. `secrets`: what
 * becomes of those they made for others. A directory cannot say, so they stay until a person does.
 */
export async function removeMember(
  w: Write,
  person: { id: string; name: string; email: string; role: OrganizationRole },
  by: Actor,
  secrets: { keptBy: string | null } | "undecided",
): Promise<void> {
  const { tx, organizationId: org } = w;
  const userId = person.id;
  if (ownerRole(person.role)) await keepOwner(w, userId);
  await dropLinks(w, person);
  const removed = await tx
    .delete(notification)
    .where(and(eq(notification.organizationId, org), eq(notification.userId, userId)))
    .returning({ id: notification.secretId });
  for (const { id } of removed) await deleteSecret(tx, org, id);
  await dropOwnConnections(w, by, userId);
  const made =
    secrets === "undecided"
      ? names((await secretsMadeBy(tx, org, [userId])).get(userId) ?? [])
      : await settleSecrets(w, userId, secrets.keptBy);
  const fate = secrets === "undecided" ? "undecided" : secrets.keptBy ? "kept" : "ended";
  await tx.delete(member).where(membership(org, userId));
  // After the membership is gone, so that nothing they start meanwhile is missed.
  const jobs = await stopJobsOf(w, userId, by);
  await tx
    .insert(federatedIdentity)
    .values({ organizationId: org, userId, blocked: true })
    .onConflictDoUpdate({
      target: [federatedIdentity.organizationId, federatedIdentity.userId],
      set: { blocked: true },
    });
  await tx
    .update(apiToken)
    .set({ revokedAt: sql`now()` })
    .where(
      and(
        eq(apiToken.organizationId, org),
        eq(apiToken.userId, userId),
        isNull(apiToken.revokedAt),
      ),
    );
  await tx
    .delete(projectMember)
    .where(
      and(
        eq(projectMember.userId, userId),
        inArray(
          projectMember.projectId,
          tx.select({ id: project.id }).from(project).where(eq(project.organizationId, org)),
        ),
      ),
    );
  await tx
    .update(schedule)
    .set({ enabled: false, nextRunAt: null, problem: ownerLeft })
    .where(and(eq(schedule.organizationId, org), eq(schedule.ownerUserId, userId)));
  await tx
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
  await w.audit(
    by,
    "member.remove",
    { kind: "person", id: userId, name: person.name },
    {
      previous: person.role,
      ...(made.length && { [fate]: made }),
      ...(jobs && { jobs }),
    },
  );
  await w.notify("settings", userId);
}
/** Decides about what somebody left behind whom the directory took away. */
export function settleFormer(hub: Hub, p: Principal, userId: string, keep: boolean) {
  return write(hub, p.organizationId, async (w) => {
    const by = await manager(w, p);
    const [person] = await w.tx
      .select({ name: user.name })
      .from(federatedIdentity)
      .innerJoin(user, eq(user.id, federatedIdentity.userId))
      .where(and(identity(w.organizationId, userId), eq(federatedIdentity.blocked, true)));
    if (!person) throw notFound("former member");
    const made = await settleSecrets(w, userId, keep ? by.userId : null);
    if (!made.length) return;
    await w.audit(
      actor(by),
      "member.secrets",
      { kind: "person", id: userId, name: person.name },
      { [keep ? "kept" : "ended"]: made },
    );
    await w.notify("settings", userId);
  });
}

/** Lets somebody who lost their phone and their codes sign in with the password alone, once more. */
export function clearSecondFactor(hub: Hub, p: Principal, userId: string) {
  return write(hub, p.organizationId, async (w) => {
    const by = await manager(w, p);
    const person = await target(w, userId, by);
    if (!(await dropSecondFactor(w, userId)))
      throw new ShiftError("conflict", `${person.name} has no second factor.`);
    await w.audit(actor(by), "second_factor.remove", {
      kind: "person",
      id: userId,
      name: person.name,
    });
    await w.notify("settings", userId);
  });
}
async function dropSecondFactor(w: Write, userId: string): Promise<boolean> {
  await w.tx.update(user).set({ twoFactorEnabled: false }).where(eq(user.id, userId));
  const gone = await w.tx.delete(twoFactor).where(eq(twoFactor.userId, userId)).returning();
  return gone.length > 0;
}

/**
 * A link that gives an owner a new password and takes their second factor away. Only for whoever
 * can run commands on the hub's machine, and so could read the database anyway.
 */
export async function recoverOwner(hub: Hub, email?: string) {
  const owners = (
    await memberQuery(hub.db)
      .where(email ? eq(user.email, email.toLowerCase()) : undefined)
      .orderBy(member.createdAt)
  ).filter((row) => ownerRole(organizationRole.parse(row.role)));
  const [owner] = owners;
  if (!owner)
    throw new ShiftError("not_found", email ? `${email} is not an owner.` : "There is no owner.");
  return write(hub, owner.organizationId, async (w) => {
    await lockOrganization(w);
    const machine: Actor = { kind: "system", id: "command", name: "The hub's command line" };
    await dropSecondFactor(w, owner.id);
    const [local] = await w.tx.select({ id: account.id }).from(account).where(credential(owner.id));
    // Somebody who always came through the identity provider has no password to replace yet.
    if (!local)
      await w.tx.insert(account).values({
        id: newId("acct"),
        accountId: owner.id,
        userId: owner.id,
        providerId: "credential",
      });
    const { link: url } = await issue(w, hub, machine, owner.id, {
      email: owner.email,
      role: organizationRole.parse(owner.role),
      membershipId: owner.membershipId,
    });
    return { email: owner.email, link: url };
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
  by: Actor,
  /** Whose rights the link stands on. It dies with them. */
  createdBy: string,
  {
    email,
    role,
    membershipId,
  }: { email: string; role: OrganizationRole; membershipId: string | null },
  replaces: (role: OrganizationRole) => void = () => {},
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
  for (const row of old) replaces(row.role);
  const [row] = await w.tx
    .insert(accessLink)
    .values({
      id,
      organizationId,
      email,
      role,
      membershipId,
      hash: hash(token),
      createdBy,
      expiresAt: membershipId ? sql`now() + interval '30 minutes'` : sql`now() + interval '7 days'`,
    })
    .returning();
  await w.audit(
    by,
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
    return issue(w, hub, actor(by), by.userId, { ...input, membershipId: null }, (role) => {
      if (ownerRole(role)) requireCan(by, "manageOwners");
    });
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

// A password signs in to every organization of its owner, so one of them alone cannot reset it.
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
    return issue(w, hub, actor(by), by.userId, person);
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
