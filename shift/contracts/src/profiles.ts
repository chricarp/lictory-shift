import { z } from "zod";

// An execution profile joins a harness, a model, where its calls go and what it may do alone.

export const harnesses = {
  claude: {
    label: "Claude Code",
    driver: "claudeAgent",
    wires: ["anthropic-messages"],
    signIn: { variable: "CLAUDE_CODE_OAUTH_TOKEN", shared: false },
  },
  codex: {
    label: "Codex",
    driver: "codex",
    wires: ["openai-responses"],
    signIn: { variable: "CODEX_ACCESS_TOKEN", shared: true },
  },
  copilot: {
    label: "GitHub Copilot",
    driver: "acpRegistry",
    wires: ["openai-chat", "openai-responses", "anthropic-messages"],
    // GitHub issues Copilot tokens to personal accounts only.
    signIn: { variable: "COPILOT_GITHUB_TOKEN", shared: false },
  },
  opencode: {
    label: "OpenCode",
    driver: "opencode",
    wires: ["openai-chat", "openai-responses", "anthropic-messages"],
    signIn: { variable: "OPENCODE_API_KEY", shared: true },
  },
  antigravity: {
    label: "Antigravity",
    driver: "antigravity",
    wires: [],
    signIn: { variable: "GEMINI_API_KEY", shared: true },
  },
  grok: {
    label: "Grok Build",
    driver: "cursor",
    wires: [],
    signIn: { variable: "CURSOR_API_KEY", shared: true },
  },
  kiro: {
    label: "Kiro",
    driver: "kiro",
    wires: [],
    signIn: { variable: "KIRO_API_KEY", shared: false },
  },
  pi: {
    label: "Pi",
    driver: "pi",
    wires: ["openai-chat", "openai-responses", "anthropic-messages"],
    signIn: null,
  },
  acp: { label: "ACP agent", driver: "acpRegistry", wires: [], signIn: null },
} as const satisfies Record<
  string,
  {
    label: string;
    driver: string;
    wires: readonly ModelWire[];
    /**
     * The environment variable the harness reads its own sign-in from, for a `harness-login`
     * connection. `shared: false`: the token is one person's subscription, never a company credential.
     */
    signIn: { variable: string; shared: boolean } | null;
  }
>;
export type Harness = keyof typeof harnesses;
export const harnessIds = Object.keys(harnesses) as [Harness, ...Harness[]];
export const harness = z.enum(harnessIds);

/** `values: null` is on or off. Which values a model accepts is the harness's to say; these are the usual ones. */
export type HarnessOption = { id: string; label: string; values: readonly string[] | null };
/** Null: the agent names its options itself when it starts, so any are accepted. */
export const harnessOptions: Record<Harness, readonly HarnessOption[] | null> = {
  claude: [
    { id: "effort", label: "Reasoning", values: ["low", "medium", "high", "xhigh", "max"] },
    { id: "fastMode", label: "Fast mode", values: null },
  ],
  codex: [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      values: ["minimal", "low", "medium", "high", "xhigh"],
    },
    { id: "serviceTier", label: "Service tier", values: ["default", "fast"] },
  ],
  copilot: null,
  opencode: [
    { id: "variant", label: "Reasoning", values: ["low", "medium", "high", "xhigh"] },
    { id: "agent", label: "Mode", values: ["build", "plan"] },
  ],
  antigravity: null,
  grok: null,
  kiro: [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      values: ["low", "medium", "high", "xhigh", "max"],
    },
  ],
  pi: [
    {
      id: "thinking",
      label: "Thinking",
      values: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    },
  ],
  acp: null,
};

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

type ProviderFacts = {
  label: string;
  /** What the provider's own endpoint speaks. */
  wires: readonly ModelWire[];
  /** Used when the connection names none. Null: the connection must. */
  baseUrl: string | null;
  baseUrlHint: string | null;
  secret: "required" | "optional";
  secretHint: string;
};
export const providerFacts: Record<ModelProvider, ProviderFacts> = {
  anthropic: {
    label: "Anthropic",
    wires: ["anthropic-messages"],
    baseUrl: "https://api.anthropic.com",
    baseUrlHint: null,
    secret: "required",
    secretHint: "API key",
  },
  openai: {
    label: "OpenAI",
    wires: ["openai-responses", "openai-chat"],
    baseUrl: "https://api.openai.com/v1",
    baseUrlHint: null,
    secret: "required",
    secretHint: "Project API key",
  },
  google: {
    label: "Google Gemini",
    wires: ["openai-chat"],
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    baseUrlHint: null,
    secret: "required",
    secretHint: "Gemini API key",
  },
  azure: {
    label: "Azure",
    wires: ["openai-responses", "openai-chat", "anthropic-messages"],
    baseUrl: null,
    baseUrlHint: "https://<resource>.services.ai.azure.com",
    secret: "required",
    secretHint: "Resource key",
  },
  bedrock: {
    label: "Amazon Bedrock",
    wires: ["anthropic-messages", "openai-responses", "openai-chat"],
    baseUrl: null,
    baseUrlHint: "https://bedrock-mantle.<region>.api.aws",
    secret: "required",
    secretHint: "Bedrock API key",
  },
  vertex: {
    label: "Google Vertex AI",
    wires: ["openai-chat"],
    baseUrl: null,
    baseUrlHint:
      "https://aiplatform.googleapis.com/v1/projects/<project>/locations/<location>/endpoints/openapi",
    secret: "required",
    secretHint: "Service account key (JSON)",
  },
  openrouter: {
    label: "OpenRouter",
    wires: ["openai-chat", "openai-responses", "anthropic-messages"],
    baseUrl: "https://openrouter.ai/api/v1",
    baseUrlHint: null,
    secret: "required",
    secretHint: "API key",
  },
  "self-hosted": {
    label: "Self-hosted",
    wires: ["openai-chat", "openai-responses", "anthropic-messages"],
    baseUrl: null,
    baseUrlHint: "http://<host>:8000/v1",
    secret: "optional",
    secretHint: "API key, if the server asks for one",
  },
  "harness-login": {
    label: "The agent's own sign-in",
    wires: [],
    baseUrl: null,
    baseUrlHint: null,
    secret: "required",
    secretHint: "Token of the agent's own sign-in",
  },
};

const microUsd = z.number().int().nonnegative().max(1e10);
/** Micro-dollars per million tokens. Absent means unknown, which is never shown as zero. */
export const modelPrice = z.object({
  input: microUsd,
  /** Absent: cached input counts as input. */
  cachedInput: microUsd.optional(),
  /** Absent: 1.25 times the input price. */
  cacheWrite: microUsd.optional(),
  output: microUsd,
  /** What a whole call costs when its input is longer than `above` tokens. */
  longContext: z
    .object({
      above: z.number().int().positive(),
      input: microUsd,
      cachedInput: microUsd.optional(),
      output: microUsd,
    })
    .optional(),
});
export type ModelPrice = z.infer<typeof modelPrice>;

export const modelEntry = z.object({
  id: z.string().min(1).max(200),
  label: z.string().max(120).optional(),
  /** Entered by a person or named by the provider. Absent: the vendor's list price, if there is one. */
  price: modelPrice.optional(),
});
export type ModelEntry = z.infer<typeof modelEntry>;

export const modelConnectionInput = z.object({
  name: z.string().trim().min(1).max(80),
  /** The provider, the kind and the harness of a connection never change: add another connection. */
  provider: z.enum(modelProviders),
  credentialKind: z.enum(credentialKinds),
  /** For `harness-login`: the harness this sign-in belongs to. */
  harness: harness.nullable().default(null),
  /** Which protocols the endpoint itself speaks. The gateway never translates between them. Empty: all the provider has. */
  wires: z.array(z.enum(modelWires)).max(3).default([]),
  baseUrl: z
    .url({ protocol: /^https?$/ })
    .max(500)
    .nullable()
    .default(null),
  /** Write-only. Omitted on update keeps the stored one. */
  secret: z.string().trim().min(1).max(8000).optional(),
  models: z.array(modelEntry).max(200).default([]),
});
export type ModelConnectionInput = z.input<typeof modelConnectionInput>;

export type ModelConnectionView = {
  id: string;
  name: string;
  credentialKind: CredentialKind;
  /** Set for `person`. */
  owner: { id: string; name: string } | null;
  enabled: boolean;
  /** Profiles in use that name it. */
  profiles: number;
  steps: ("update" | "test" | "enable" | "disable" | "remove")[];
  /** Why the provider did not answer when it was last asked, or null. */
  problem: string | null;
  /** When it was last asked. Null: never, so nobody knows whether it works. */
  checkedAt: string | null;
  /** Null for a colleague's own connection, of which only the name is shown. */
  settings: {
    provider: ModelProvider;
    harness: Harness | null;
    wires: ModelWire[];
    baseUrl: string | null;
    hasSecret: boolean;
    models: ModelEntry[];
  } | null;
};
/** What `POST /model-connections/discover` asks, before a connection is saved. */
export const discoverModelsInput = modelConnectionInput
  .pick({ provider: true, credentialKind: true, wires: true, baseUrl: true, secret: true })
  .extend({ harness: harness.nullable().default(null) });
export const testConnectionInput = z.object({
  /** Also asks this model for one word over every protocol, which the provider bills. */
  model: z.string().max(200).nullable().default(null),
});
export type ConnectionTest = {
  ok: boolean;
  checks: { name: string; ok: boolean; detail: string; ms: number }[];
};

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
  model: z.string().min(1).max(200).nullable(),
  /** Models of the same connection the harness may also use, such as a small one for subagents. */
  additionalModels: z.array(z.string().min(1).max(200)).max(20).default([]),
  /** Harness options by the engine's option id, such as `effort`. */
  options: z.record(z.string().max(80), z.union([z.string().max(200), z.boolean()])).default({}),
  runtimeMode: z.enum(runtimeModes).default("auto-accept-edits"),
  /** For `acp`: the command the node runs. */
  command: z.array(z.string().max(500)).max(40).nullable().default(null),
  poolId: z.string().nullable().default(null),
  maxMinutes: z.number().int().min(1).max(1440).default(120),
});
export type ProfileInput = z.infer<typeof profileInput>;

export type ProfileView = z.output<typeof profileInput> & {
  id: string;
  /** Joined by name, so a list needs no second request. */
  connection: { id: string; name: string } | null;
  /** The person whose own connection it uses. Only that person can start work with it. */
  owner: { id: string; name: string } | null;
  archived: boolean;
  /** Why work cannot start with it now, for whoever asks. */
  problem: string | null;
  steps: ("update" | "archive" | "restore")[];
};
