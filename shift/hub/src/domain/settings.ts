import { isDeepStrictEqual } from "node:util";
import {
  applyFloor,
  organizationSettings,
  type OrganizationSettings,
  type PolicyFloor,
  type ProjectPolicy,
} from "@lictory/shift-contracts";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { member, organization } from "../db/auth-schema.ts";
import type { Executor } from "../db/client.ts";
import { modelConnection, organizationSetting, signInProvider } from "../db/schema.ts";
import { actor, refresh, requireCan, type Principal } from "./access.ts";
import { notFound, write, type Hub } from "./core.ts";
import { lockOrganization } from "./organizations.ts";

export type Rules = OrganizationSettings & {
  /** Only owners may still sign in with a password. */
  enforced: boolean;
  floor: PolicyFloor & { personalConnections: boolean };
  privateProjects: boolean;
};

/** The organization's settings with every default filled in. */
export async function organizationRules(tx: Executor, organizationId: string): Promise<Rules> {
  const [row] = await tx
    .select({
      settings: organizationSetting.settings,
      enforced: sql<boolean>`coalesce((${signInProvider.settings}->>'enforce')::boolean, false)`,
    })
    .from(organization)
    .leftJoin(organizationSetting, eq(organizationSetting.organizationId, organization.id))
    .leftJoin(signInProvider, eq(signInProvider.organizationId, organization.id))
    .where(eq(organization.id, organizationId));
  const settings = organizationSettings.parse(row?.settings ?? {});
  const enforced = row?.enforced ?? false;
  const personalConnections = settings.floor.personalConnections ?? !enforced;
  const privateProjects = settings.privateProjects ?? enforced;
  return {
    ...settings,
    enforced,
    privateProjects,
    floor: { ...settings.floor, personalConnections },
  };
}

/** The model connections that belong to the organization and not to one person. */
export const sharedConnections = (tx: Executor, organizationId: string) =>
  tx
    .select({ id: modelConnection.id, name: modelConnection.name })
    .from(modelConnection)
    .where(
      and(
        eq(modelConnection.organizationId, organizationId),
        ne(modelConnection.credentialKind, "person"),
        isNull(modelConnection.removedAt),
      ),
    )
    .orderBy(modelConnection.name);
/** Refuses a list that adds something else. One that was removed since may stay on it. */
export async function requireShared(
  tx: Executor,
  organizationId: string,
  ids: readonly string[] | null | undefined,
  before: readonly string[] | null | undefined,
) {
  const added = ids?.filter((id) => !before?.includes(id)) ?? [];
  if (!added.length) return;
  const known = new Set((await sharedConnections(tx, organizationId)).map((c) => c.id));
  if (added.some((id) => !known.has(id))) throw notFound("model connection");
}

/** The policy this project runs under, with the organization's floor. */
export const policyOf = async (
  tx: Executor,
  row: { organizationId: string; policy: ProjectPolicy },
): Promise<ProjectPolicy> =>
  applyFloor(row.policy, (await organizationRules(tx, row.organizationId)).floor);

/**
 * With sign-on enforced, what works in somebody's name stops when they stop signing in, because a
 * directory that let them go tells us only by refusing that. Null: it may go on.
 */
export async function signOnProblem(
  tx: Executor,
  organizationId: string,
  userId: string,
  rules?: Rules,
): Promise<string | null> {
  const { enforced, signOnDays } = rules ?? (await organizationRules(tx, organizationId));
  if (!enforced) return null;
  const [recent] = await tx
    .select({ id: member.id })
    .from(member)
    .where(
      and(
        eq(member.organizationId, organizationId),
        eq(member.userId, userId),
        sql`${member.signedInAt} > (now() at time zone 'utc') - make_interval(days => ${signOnDays})`,
      ),
    );
  return recent
    ? null
    : `Its owner has not signed in for ${signOnDays} days. It goes on when they do.`;
}

export async function readSettings(hub: Hub, p: Principal) {
  requireCan(p, "manageOrganization");
  const [row] = await hub.db
    .select()
    .from(organizationSetting)
    .where(eq(organizationSetting.organizationId, p.organizationId));
  const { enforced } = await organizationRules(hub.db, p.organizationId);
  return { settings: organizationSettings.parse(row?.settings ?? {}), enforced };
}

export function updateSettings(
  hub: Hub,
  p: Principal,
  change: Partial<OrganizationSettings>,
): Promise<void> {
  return write(hub, p.organizationId, async (w) => {
    await lockOrganization(w);
    const by = await refresh(w.tx, p);
    requireCan(by, "manageOrganization");
    const [row] = await w.tx
      .select()
      .from(organizationSetting)
      .where(eq(organizationSetting.organizationId, w.organizationId));
    const before = organizationSettings.parse(row?.settings ?? {});
    const settings = organizationSettings.parse({ ...before, ...change });
    await requireShared(
      w.tx,
      w.organizationId,
      settings.floor.modelConnections,
      before.floor.modelConnections,
    );
    const changed = (Object.keys(settings) as (keyof OrganizationSettings)[]).filter(
      (key) => !isDeepStrictEqual(before[key], settings[key]),
    );
    if (!changed.length) return;
    const values = { organizationId: w.organizationId, settings };
    await w.tx
      .insert(organizationSetting)
      .values(values)
      .onConflictDoUpdate({ target: organizationSetting.organizationId, set: values });
    const only = (from: OrganizationSettings) =>
      Object.fromEntries(changed.map((key) => [key, from[key]]));
    await w.audit(
      actor(by),
      "organization.settings",
      { kind: "organization", id: w.organizationId },
      { from: only(before), to: only(settings) },
    );
    await w.notify("settings", w.organizationId);
    // Held-back work is looked at again under the new rules.
    await w.notify("work", w.organizationId);
  });
}
