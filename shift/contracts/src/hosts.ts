import { z } from "zod";

export const hostConfig = z.object({
  /** Web origin, including any installation prefix, without /api/v3 or /api/v4. */
  baseUrl: z.url().max(500),
  appId: z
    .string()
    .regex(/^[1-9]\d*$/)
    .optional(),
  installationId: z
    .string()
    .regex(/^[1-9]\d*$/)
    .optional(),
});
export const hostInput = z.object({
  name: z.string().trim().min(1).max(80),
  kind: z.enum(["github", "gitlab"]),
  config: hostConfig,
  /** A fine-grained token, project/group token, or the GitHub App's private key. */
  secret: z.string().trim().min(1).max(16000).optional(),
  webhookSecret: z.string().min(16).max(500).nullable().optional(),
});
export const manifestInput = hostInput.pick({ name: true }).extend({
  baseUrl: hostConfig.shape.baseUrl.default("https://github.com"),
  organization: z
    .string()
    .regex(/^[a-z0-9-]+$/i)
    .max(100)
    .optional(),
});
export const changeInput = z.object({
  headSha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
});
export const reviewVerdict = changeInput
  .extend({
    verdict: z.enum(["approve", "request_changes"]),
    summary: z.string().trim().min(1).max(8000),
  })
  .strict();
