import { z } from "zod";

// An execution profile joins a harness, a model, where its calls go and what it may do alone.

export const harnesses = {
  claude: { label: "Claude Code", driver: "claudeAgent", wires: ["anthropic-messages"] },
  codex: { label: "Codex", driver: "codex", wires: ["openai-responses"] },
  copilot: {
    label: "GitHub Copilot",
    driver: "acpRegistry",
    wires: ["openai-chat", "openai-responses", "anthropic-messages"],
  },
  opencode: {
    label: "OpenCode",
    driver: "opencode",
    wires: ["openai-chat", "openai-responses", "anthropic-messages"],
  },
  antigravity: { label: "Antigravity", driver: "antigravity", wires: [] },
  grok: { label: "Grok Build", driver: "cursor", wires: [] },
  kiro: { label: "Kiro", driver: "kiro", wires: [] },
  pi: {
    label: "Pi",
    driver: "pi",
    wires: ["openai-chat", "openai-responses", "anthropic-messages"],
  },
  acp: { label: "ACP agent", driver: "acpRegistry", wires: [] },
} as const satisfies Record<string, { label: string; driver: string; wires: readonly ModelWire[] }>;
export type Harness = keyof typeof harnesses;
export const harnessIds = Object.keys(harnesses) as [Harness, ...Harness[]];
export const harness = z.enum(harnessIds);

export const modelWires = ["openai-chat", "openai-responses", "anthropic-messages"] as const;
export type ModelWire = (typeof modelWires)[number];

/**
 * Who a model credential belongs to. Unattended and shared work may only use `workload` and
 * `private`: provider terms do not let a company share a person's subscription.
 */
export const credentialKinds = ["workload", "private", "person"] as const;
export type CredentialKind = (typeof credentialKinds)[number];

export const modelProviders = [
  "anthropic",
  "openai",
  "google",
  "azure",
  "bedrock",
  "vertex",
  "openrouter",
  "self-hosted",
  "harness-login",
] as const;
export type ModelProvider = (typeof modelProviders)[number];

/** Micro-dollars per million tokens. Absent means unknown, which is never shown as zero. */
export const modelPrice = z.object({
  input: z.number().int().nonnegative(),
  cachedInput: z.number().int().nonnegative().optional(),
  output: z.number().int().nonnegative(),
});

export const modelEntry = z.object({
  id: z.string().min(1).max(200),
  label: z.string().max(120).optional(),
  price: modelPrice.optional(),
  contextTokens: z.number().int().positive().optional(),
});
export type ModelEntry = z.infer<typeof modelEntry>;

export const modelConnectionInput = z.object({
  name: z.string().trim().min(1).max(80),
  provider: z.enum(modelProviders),
  credentialKind: z.enum(credentialKinds),
  /** Which protocols the endpoint itself speaks. The gateway never translates between them. */
  wires: z.array(z.enum(modelWires)).max(3),
  baseUrl: z.url().max(500).nullable(),
  /** Write-only. Omitted on update keeps the stored one. */
  secret: z.string().max(8000).optional(),
  models: z.array(modelEntry).max(200),
});

export const runtimeModes = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const;
export type RuntimeMode = (typeof runtimeModes)[number];

export const profileInput = z.object({
  name: z.string().trim().min(1).max(80),
  harness,
  /** Null: the harness signs in by itself (a person's profile, or a native cloud identity on the node). */
  connectionId: z.string().nullable(),
  model: z.string().max(200).nullable(),
  /** Harness options by the engine's option id, such as `effort`. */
  options: z.record(z.string(), z.union([z.string(), z.boolean()])).default({}),
  runtimeMode: z.enum(runtimeModes).default("auto-accept-edits"),
  /** For `acp`: the command the node runs. */
  command: z.array(z.string().max(500)).max(40).nullable().default(null),
  poolId: z.string().nullable().default(null),
  maxMinutes: z.number().int().min(1).max(1440).default(120),
});
export type ProfileInput = z.infer<typeof profileInput>;
