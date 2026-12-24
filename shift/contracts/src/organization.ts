import { z } from "zod";
import { organizationRole, projectRole, tokenScopes } from "./access.ts";
import { policyFloor } from "./floor.ts";

const name = z.string().trim().min(1).max(120);
const email = z.email().max(254).toLowerCase();
const password = z.string().min(12).max(128);
const token = z.string().min(1).max(512);

export const setupInput = z.object({ token, organization: name, name, email, password });
export const inviteInput = z.object({ email, role: organizationRole });
export const acceptInvitationInput = z.object({
  token,
  email,
  name: name.optional(),
  password: password.optional(),
});
export const resetPasswordInput = z.object({ token, password });
export const apiTokenInput = z.object({
  name,
  service: z.boolean().default(false),
  scopes: z.array(z.enum(tokenScopes)).min(1).max(tokenScopes.length),
  projectIds: z.array(z.string().min(1).max(128)).min(1).max(200).nullable().default(null),
  /** Absent: 90 days from now, or the organization's longest if that is shorter. */
  expiresAt: z.iso.datetime().optional(),
});
export const auditFilter = z.object({
  actor: name.optional(),
  action: name.optional(),
  target: name.optional(),
  outcome: z.enum(["done", "refused", "failed"]).optional(),
  /** "false" leaves out what somebody only looked at. */
  reads: z.enum(["true", "false"]).optional(),
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
  cursor: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
const https = z
  .url({ protocol: /^https$/ })
  .max(2048)
  .refine((value) => {
    const url = URL.parse(value);
    return !!url && !url.username && !url.password && !url.hash;
  });
export const auditWebhookInput = z.object({
  url: https,
  /** Signs every body: `X-Shift-Signature: sha256=…`. */
  secret: z.string().min(32).max(4096),
  /** For receivers that ask for a token of their own. */
  header: z
    .object({
      name: z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,99}$/),
      value: z
        .string()
        .min(1)
        .max(4096)
        .regex(/^[\x20-\x7e]+$/),
    })
    .nullable()
    .default(null),
});

export const TOKEN_DAYS = 90;
const settings = {
  /** Everybody signs in again after this. */
  sessionHours: z.number().int().min(1).max(720),
  /** The longest any API token lives. */
  tokenMaxDays: z.number().int().min(1).max(366),
  /** With sign-on enforced: how long tokens and schedules go on without their owner signing in. */
  signOnDays: z.number().int().min(1).max(90),
  /** Owners and administrators who sign in with a password also need a second factor. */
  requireSecondFactor: z.boolean(),
  /** How long transcripts, instructions, diffs and single model calls are kept after a job ended. */
  retentionDays: z.number().int().min(1).max(3650),
  /**
   * New projects are private unless whoever creates one says otherwise. Null: when single sign-on is
   * required, because then everybody in the directory may come in.
   */
  privateProjects: z.boolean().nullable(),
  /** The npm registry the coding agents come from. Null: the public one. */
  agentRegistry: z
    .url({ protocol: /^https?$/ })
    .max(2048)
    .refine((value) => {
      const url = URL.parse(value);
      return !!url && !url.username && !url.password && !url.search && !url.hash;
    }, "Leave credentials, ? and # out of the address.")
    .nullable(),
  floor: policyFloor,
};
export const organizationSettings = z.object({
  sessionHours: settings.sessionHours.default(168),
  tokenMaxDays: settings.tokenMaxDays.default(365),
  signOnDays: settings.signOnDays.default(14),
  requireSecondFactor: settings.requireSecondFactor.default(false),
  retentionDays: settings.retentionDays.default(180),
  privateProjects: settings.privateProjects.default(null),
  agentRegistry: settings.agentRegistry.default(null),
  floor: settings.floor.default(policyFloor.parse({})),
});
/** What is left out stays as it is, so nothing here has a default. */
export const organizationSettingsInput = z.object(settings).partial();
export type OrganizationSettings = z.infer<typeof organizationSettings>;

const assignedRole = organizationRole.exclude(["owner"]);
export const oidcInput = z.object({
  issuer: https.refine((value) => !URL.parse(value)?.search),
  clientId: name,
  clientSecret: z.string().min(1).max(4096).optional(),
  domains: z
    .array(
      z
        .hostname()
        .toLowerCase()
        .refine((host) => host.includes(".")),
    )
    .min(1)
    .max(20),
  defaultRole: assignedRole.default("viewer"),
  mappings: z
    .array(
      z.union([
        /** Whoever has it gets this role in one project, beside their role in the organization. */
        z.object({ claim: name, value: name, projectId: name, role: projectRole }),
        // Strict: a project somebody misspelled must not become a role everywhere.
        z.strictObject({ claim: name, value: name, role: assignedRole }),
      ]),
    )
    .max(200)
    .default([]),
  enforce: z.boolean().default(false),
});
export type OidcSettings = Omit<z.infer<typeof oidcInput>, "clientSecret">;
