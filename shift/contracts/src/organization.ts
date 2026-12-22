import { z } from "zod";
import { organizationRole, tokenScopes } from "./access.ts";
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
  expiresAt: z.iso.datetime().nullable().default(null),
});
export const auditFilter = z.object({
  actor: name.optional(),
  action: name.optional(),
  target: name.optional(),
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
export const auditWebhookInput = z.object({ url: https, secret: z.string().min(32).max(4096) });

export const TOKEN_DAYS = 90;
export const organizationSettings = z.object({
  /** Everybody signs in again after this. */
  sessionHours: z.number().int().min(1).max(720).default(168),
  /** The longest any API token lives. */
  tokenMaxDays: z.number().int().min(1).max(366).default(365),
  /** With sign-on enforced: how long tokens and schedules go on without their owner signing in. */
  signOnDays: z.number().int().min(1).max(90).default(14),
  /** Owners and administrators who sign in with a password also need a second factor. */
  requireSecondFactor: z.boolean().default(false),
  /** How long transcripts, instructions, diffs and single model calls are kept after a job ended. */
  retentionDays: z.number().int().min(1).max(3650).default(180),
  floor: policyFloor.default(policyFloor.parse({})),
});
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
    .array(z.object({ claim: name, value: name, role: assignedRole }))
    .max(50)
    .default([]),
  enforce: z.boolean().default(false),
});
export type OidcSettings = Omit<z.infer<typeof oidcInput>, "clientSecret">;
