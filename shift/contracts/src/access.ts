import { z } from "zod";

// Roles are how people are configured; capabilities are what code checks. Domain code asks
// `can(...)`, never compares a role name.

export const organizationRoles = ["owner", "admin", "operator", "member", "viewer"] as const;
export type OrganizationRole = (typeof organizationRoles)[number];
export const organizationRole = z.enum(organizationRoles);

export const projectRoles = ["maintainer", "developer", "viewer"] as const;
export type ProjectRole = (typeof projectRoles)[number];
export const projectRole = z.enum(projectRoles);

export const organizationCapabilities = [
  "manageOrganization",
  "manageMembers",
  "manageOwners",
  "manageSignIn",
  "manageApiTokens",
  "readAudit",
  "readFleet",
  "manageFleet",
  "manageProfiles",
  "manageConnections",
  "manageBudgets",
  "readUsage",
  "createProject",
] as const;
export type OrganizationCapability = (typeof organizationCapabilities)[number];

export const projectCapabilities = [
  "readProject",
  "startJob",
  "steerJob",
  "answerRequest",
  /** The full engine interface of a job: a shell in that job's sandbox. */
  "openWorkspace",
  "mergeChange",
  "manageProject",
] as const;
export type ProjectCapability = (typeof projectCapabilities)[number];

const allOrganization = organizationCapabilities;
export const organizationGrants: Record<OrganizationRole, readonly OrganizationCapability[]> = {
  owner: allOrganization,
  // Whoever chooses the identity provider can sign in as anyone it vouches for, owners included.
  admin: allOrganization.filter((grant) => grant !== "manageOwners" && grant !== "manageSignIn"),
  // Runs the machines without being able to read code or answer for a project.
  operator: ["readFleet", "manageFleet", "readUsage"],
  member: ["readFleet", "createProject"],
  viewer: [],
};
export const projectGrants: Record<ProjectRole, readonly ProjectCapability[]> = {
  maintainer: projectCapabilities,
  developer: ["readProject", "startJob", "steerJob", "answerRequest", "openWorkspace"],
  viewer: ["readProject"],
};
/** What an organization role grants on every project of the organization that is not private. */
export const implicitProjectRole: Record<OrganizationRole, ProjectRole | null> = {
  owner: "maintainer",
  admin: "maintainer",
  operator: null,
  member: "developer",
  viewer: "viewer",
};
/** Roles that also reach private projects without being added to them. */
export const reachesPrivateProjects: readonly OrganizationRole[] = ["owner"];

/** Whose code a machine may hold: what the person who let it in may read. `none` waits for an administrator. */
export const nodeReaches = ["none", "organization", "private"] as const;
export type NodeReach = (typeof nodeReaches)[number];
export const nodeReachOf = (role: OrganizationRole): NodeReach =>
  reachesPrivateProjects.includes(role)
    ? "private"
    : implicitProjectRole[role] && organizationGrants[role].includes("manageFleet")
      ? "organization"
      : "none";

/** An API token acts as its owner narrowed by its scopes, or as a service account with only them. */
export const tokenScopes = [
  "jobs:read",
  "jobs:write",
  "fleet:read",
  "audit:read",
  "config:write",
] as const;
export type TokenScope = (typeof tokenScopes)[number];
