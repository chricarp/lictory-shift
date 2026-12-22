import { z } from "zod";

export const enrollment = z.object({
  token: z.string().trim().min(1).max(200),
});

export const connectLictory = enrollment.extend({
  name: z.string().trim().min(1).max(80).default("Lictory Shift"),
  url: z.url().max(500),
  /** Trust this runner with matching, organization-visible Assist projects at enrollment. */
  autoMap: z.boolean().default(true),
});

export const mapLictoryProject = z.object({
  projectId: z.string().min(1),
  mapped: z.boolean(),
});

export const lictoryConnection = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string(),
  protocol: z.literal(1),
  version: z.string(),
  runnerId: z.string(),
  runnerName: z.string(),
  organizationId: z.string(),
  /** Null: that server does not say it. */
  organizationName: z.string().nullable(),
  personal: z.literal(false),
  health: z.enum(["connecting", "online", "offline", "disconnected"]),
  lastSeenAt: z.iso.datetime().nullable(),
  problem: z.string().nullable(),
  freeSlots: z.number().int(),
  harnesses: z.array(z.string()),
  autoMap: z.boolean(),
  mappings: z.array(z.object({ projectId: z.string(), repository: z.string() })),
});
export type LictoryConnection = z.output<typeof lictoryConnection>;
