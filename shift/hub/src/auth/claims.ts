import {
  projectRoles,
  type OidcSettings,
  type OrganizationRole,
  type ProjectRole,
} from "@lictory/shift-contracts";
import { z } from "zod";

/** Why a sign-in was refused, for the organization's owners. */
export class Refused extends Error {}

/** The claims of a verified ID token, with those of userinfo where the token has none. */
export type Claims = Record<string, unknown> & {
  /** Userinfo did not answer, so what is missing here is not known. */
  unread?: true;
};
export type Identity = {
  sub: string;
  email: string;
  name: string | null;
  /** Null: the provider did not say what would decide it. */
  role: OrganizationRole | null;
  /** Roles in single projects. Null: the provider did not say. */
  projects: Map<string, ProjectRole> | null;
};

const identity = z.object({
  sub: z.string().min(1).max(255),
  email: z.email().max(254).toLowerCase(),
  name: z.string().trim().max(200).nullish(),
});
const yes = (value: unknown) => value === true || value === 1 || value === "1" || value === "true";
const no = (value: unknown) => value === false || value === 0 || value === "0" || value === "false";

// Entra ID says nothing about `email_verified`. An issuer of one tenant speaks for one company only,
// and its own owner listed the domains. Accounts of private people share one tenant.
const consumers = "9188040d-6c67-4c5b-b112-36a304b66dad";
const guid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const tenants = [
  new RegExp(
    `^https://login\\.(?:microsoftonline\\.com|microsoftonline\\.us|partner\\.microsoftonline\\.cn)/(${guid})/v2\\.0/?$`,
    "i",
  ),
  new RegExp(`^https://sts\\.windows\\.net/(${guid})/?$`, "i"),
];
/** The company behind an Entra ID issuer, or null for any other issuer. */
export function tenantOf(issuer: string): string | null {
  const found = tenants.map((t) => issuer.match(t)?.[1]?.toLowerCase()).find(Boolean) ?? null;
  return found === consumers ? null : found;
}

/** Above 200 groups Entra sends a pointer in their place. */
const leftOut = (claims: Claims, claim: string) =>
  (claims[claim] === undefined && !!claims.unread) ||
  Object.hasOwn((claims._claim_names as object | undefined) ?? {}, claim) ||
  (claim === "groups" && yes(claims.hasgroups));

/** Whether userinfo has to fill in what the ID token left out, as Okta's own server does. */
export const wantsMore = (claims: Claims, settings: OidcSettings): boolean =>
  !claims.email ||
  (claims.email_verified === undefined && !tenantOf(settings.issuer)) ||
  settings.mappings.some((m) => claims[m.claim] === undefined && !leftOut(claims, m.claim));

export function readClaims(claims: Claims, settings: OidcSettings): Identity {
  const parsed = identity.safeParse(claims);
  if (!parsed.success)
    throw new Refused(
      claims.email
        ? "The provider sent an email address or a subject Shift cannot read."
        : "The provider sent no email address, neither in the ID token nor from userinfo. Allow the scope `email`, or add the claim.",
    );
  const { sub, email, name } = parsed.data;
  const domain = email.split("@")[1]!;
  const tenant = tenantOf(settings.issuer);
  if (no(claims.email_verified) || no(claims.xms_edov))
    throw new Refused(`The provider says ${email} is not verified.`);
  if (tenant && claims.tid !== undefined && String(claims.tid).toLowerCase() !== tenant)
    throw new Refused("The account belongs to another Entra tenant.");
  if (!yes(claims.email_verified) && !yes(claims.xms_edov) && !tenant)
    throw new Refused(
      `The provider does not say that ${email} is verified. Let it send the claim \`email_verified\`.`,
    );
  if (!settings.domains.includes(domain))
    throw new Refused(`${domain} is not one of the organization's domains.`);
  const has = ({ claim, value }: OidcSettings["mappings"][number]) => {
    const given = claims[claim];
    return given === value || (Array.isArray(given) && given.includes(value));
  };
  let role: OrganizationRole | null = settings.defaultRole;
  for (const mapping of settings.mappings) {
    if ("projectId" in mapping) continue;
    if (leftOut(claims, mapping.claim)) {
      role = null;
      break;
    }
    if (has(mapping)) {
      role = mapping.role;
      break;
    }
  }
  const inProjects = settings.mappings.filter((m) => "projectId" in m);
  const projects = inProjects.some((m) => leftOut(claims, m.claim))
    ? null
    : new Map(
        inProjects
          .filter(has)
          // The strongest last, so it is the one that counts.
          .toSorted((a, b) => projectRoles.indexOf(b.role) - projectRoles.indexOf(a.role))
          .map((m) => [m.projectId, m.role]),
      );
  return { sub, email, name: name || null, role, projects };
}
