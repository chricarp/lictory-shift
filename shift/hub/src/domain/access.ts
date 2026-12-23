import {
  implicitProjectRole,
  organizationGrants,
  projectGrants,
  projectRoles,
  reachesPrivateProjects,
  type OrganizationCapability,
  type OrganizationRole,
  type ProjectCapability,
  type ProjectRole,
  type TokenScope,
} from "@lictory/shift-contracts";
import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import type { Executor } from "../db/client.ts";
import { member, user } from "../db/auth-schema.ts";
import { apiToken, project, projectMember } from "../db/schema.ts";
import { notFound, ShiftError, type Actor } from "./core.ts";

type TokenLimit = {
  id: string;
  scopes: readonly TokenScope[];
  projectIds: readonly string[] | null;
};
export type Person = {
  kind: "person";
  organizationId: string;
  userId: string;
  name: string;
  role: OrganizationRole;
  token: TokenLimit | null;
  /** Given by an administrator beside the role. */
  readsAudit?: boolean;
  federated?: boolean;
};
export type Service = { kind: "service"; organizationId: string; name: string; token: TokenLimit };
/** Who acts, read from the database for the verified session or token of this request. */
export type Principal = Person | Service;

const scopeOrganization: Record<TokenScope, readonly OrganizationCapability[]> = {
  "jobs:read": [],
  "jobs:write": [],
  "machines:read": ["readFleet"],
  "machines:write": ["operateMachines"],
  "usage:read": ["readUsage"],
  "audit:read": ["readAudit"],
};
// Merging and a job's shell need a signed-in person, never a token.
const scopeProject: Record<TokenScope, readonly ProjectCapability[]> = {
  "jobs:read": ["readProject"],
  "jobs:write": ["readProject", "startJob", "steerJob", "answerRequest"],
  "machines:read": [],
  "machines:write": [],
  "usage:read": [],
  "audit:read": [],
};
// A service account is not a person, so it never answers for one.
const personOnly: readonly ProjectCapability[] = [
  "answerRequest",
  "openWorkspace",
  "mergeChange",
  "manageProject",
];

export const actor = (p: Principal): Actor =>
  p.kind === "person"
    ? { kind: "person", id: p.userId, name: p.name, ...(p.token && { tokenId: p.token.id }) }
    : { kind: "service", id: p.token.id, name: p.name };

export function can(p: Principal, capability: OrganizationCapability): boolean {
  const byToken = !p.token || p.token.scopes.some((s) => scopeOrganization[s].includes(capability));
  return (
    byToken &&
    (p.kind === "service" ||
      organizationGrants[p.role].includes(capability) ||
      (capability === "readAudit" && p.readsAudit === true))
  );
}
function requireScope<C extends string>(
  p: Principal,
  cap: C,
  grants: Record<TokenScope, readonly C[]>,
) {
  if (!p.token || p.token.scopes.some((s) => grants[s].includes(cap))) return;
  const scopes = Object.entries(grants)
    .filter(([, caps]) => caps.includes(cap))
    .map(([s]) => s);
  throw new ShiftError(
    "forbidden",
    scopes.length
      ? `Use a token with scope ${scopes.join(" or ")}.`
      : "Sign in through the browser. No token scope permits this action.",
  );
}
export function requireCan(p: Principal, capability: OrganizationCapability): void {
  requireScope(p, capability, scopeOrganization);
  if (!can(p, capability))
    throw new ShiftError(
      "forbidden",
      "Your role does not allow this. Ask an administrator of your organization.",
    );
}

type ProjectFacts = { visibility: "organization" | "private"; memberRole: ProjectRole | null };
export function projectRoleOf(role: OrganizationRole, facts: ProjectFacts): ProjectRole | null {
  const implicit =
    facts.visibility === "organization" || reachesPrivateProjects.includes(role)
      ? implicitProjectRole[role]
      : null;
  return projectRoles.find((r) => r === implicit || r === facts.memberRole) ?? null;
}
export function projectCapabilitiesOf(
  p: Principal,
  projectId: string,
  facts: ProjectFacts,
): ProjectCapability[] {
  if (p.token?.projectIds && !p.token.projectIds.includes(projectId)) return [];
  const byToken = p.token && new Set(p.token.scopes.flatMap((s) => scopeProject[s]));
  if (p.kind === "service") return [...byToken!].filter((c) => !personOnly.includes(c));
  const role = projectRoleOf(p.role, facts);
  return role ? projectGrants[role].filter((c) => !byToken || byToken.has(c)) : [];
}

/** Whether a token may ever do this in a project. A person's session is not limited. */
export const tokenAllows = (p: Principal, capability: ProjectCapability) =>
  !p.token || p.token.scopes.some((s) => scopeProject[s].includes(capability));

/** The projects this principal can read, as a condition for the query itself. Always joined with `project`. */
export function readableProjects(p: Principal): SQL {
  const mine = eq(project.organizationId, p.organizationId);
  const limit = p.token?.projectIds
    ? inArray(project.id, p.token.projectIds.length ? [...p.token.projectIds] : [""])
    : undefined;
  if (!tokenAllows(p, "readProject")) return sql`false`;
  if (p.kind === "service") return and(mine, limit)!;
  if (reachesPrivateProjects.includes(p.role)) return and(mine, limit)!;
  const added = sql`exists (select 1 from ${projectMember} pm where pm.project_id = ${project.id} and pm.user_id = ${p.userId})`;
  return and(
    mine,
    limit,
    implicitProjectRole[p.role] ? or(eq(project.visibility, "organization"), added) : added,
  )!;
}

export type ProjectRow = typeof project.$inferSelect;
/** Loads a project the principal may do `capability` in. Someone who cannot even read it learns nothing. */
export async function requireProject(
  tx: Executor,
  p: Principal,
  projectId: string,
  capability: ProjectCapability,
): Promise<ProjectRow & { capabilities: ProjectCapability[] }> {
  const [row] = await tx
    .select({ project, memberRole: projectMember.role })
    .from(project)
    .leftJoin(
      projectMember,
      and(
        eq(projectMember.projectId, project.id),
        eq(projectMember.userId, p.kind === "person" ? p.userId : ""),
      ),
    )
    .where(and(eq(project.id, projectId), eq(project.organizationId, p.organizationId)));
  const capabilities = row
    ? projectCapabilitiesOf(p, projectId, {
        visibility: row.project.visibility,
        memberRole: row.memberRole,
      })
    : [];
  if (!row || !capabilities.includes("readProject")) throw notFound("project");
  requireScope(p, capability, scopeProject);
  if (!capabilities.includes(capability))
    throw new ShiftError(
      "forbidden",
      "Your role in this project does not allow this. Ask one of its maintainers.",
    );
  return { ...row.project, capabilities };
}

/**
 * The person as a member right now. Called inside the writing transaction, the row stays locked, so
 * someone removed meanwhile cannot finish a write that began before.
 */
export async function loadPerson(
  tx: Executor,
  organizationId: string,
  userId: string,
  lock = false,
): Promise<Person | null> {
  const query = tx
    .select({ role: member.role, name: user.name, readsAudit: member.readsAudit })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(and(eq(member.organizationId, organizationId), eq(member.userId, userId)));
  const [row] = lock ? await query.for("share", { of: member }) : await query;
  return row
    ? {
        kind: "person",
        organizationId,
        userId,
        name: row.name,
        role: row.role as OrganizationRole,
        readsAudit: row.readsAudit,
        token: null,
      }
    : null;
}
export async function refresh(tx: Executor, p: Principal): Promise<Principal> {
  if (p.kind === "person") {
    const now = await loadPerson(tx, p.organizationId, p.userId, true);
    if (!now) throw new ShiftError("forbidden", "You are no longer a member of this organization.");
    p = { ...p, ...now, token: p.token };
  }
  if (p.token) {
    const [active] = await tx
      .select({ id: apiToken.id })
      .from(apiToken)
      .where(
        and(
          eq(apiToken.organizationId, p.organizationId),
          eq(apiToken.id, p.token.id),
          sql`${apiToken.revokedAt} is null and (${apiToken.expiresAt} is null or ${apiToken.expiresAt} > now())`,
        ),
      )
      .for("share");
    if (!active) throw new ShiftError("unauthenticated", "Use a current API token.");
  }
  return p;
}
