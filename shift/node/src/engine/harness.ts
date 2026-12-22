import { harnesses, type Harness, type ModelWire } from "@lictory/shift-contracts/profiles";
import type { Assignment } from "@lictory/shift-contracts/node-protocol";

type Profile = Assignment["profile"];

/** The program a node must have to offer a harness. Null: the engine brings it. */
export const programs: Record<Exclude<Harness, "acp">, string | null> = {
  claude: "claude",
  codex: "codex",
  copilot: "copilot",
  opencode: "opencode",
  antigravity: "agy",
  grok: null,
  kiro: "kiro-cli",
  pi: "pi",
};

/** What the engine itself falls back to when no model is named, from its `contracts/src/model.ts`. */
const defaults: Record<string, string> = {
  codex: "gpt-6.3-astra",
  claudeAgent: "claude-opus-5-5",
  opencode: "openai/gpt-5",
  antigravity: "antigravity-default",
  cursor: "auto",
};

export type Setup = {
  settings: Record<string, unknown>;
  /** Reaches the engine through its environment, so the key is in no argument and no file of the engine. */
  environment: Record<string, string>;
  /** Files the harness reads, below the attempt's home. */
  files: { path: string; text: string }[];
  selection: {
    instanceId: string;
    model: string;
    options: { id: string; value: string | boolean }[];
  };
};

const KEY = "SHIFT_GATEWAY_KEY";
const first = (wires: ModelWire[], ...wanted: ModelWire[]) => wanted.find((w) => wires.includes(w));

/** Turns a profile into the engine's settings and what its harness needs to reach the model. */
export function harnessSetup(profile: Profile): Setup {
  const { harness, gateway } = profile;
  const { driver, label } = harnesses[harness];
  const files: Setup["files"] = [];
  const environment: Record<string, string> = { ...profile.environment };
  const root = gateway?.baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
  let model = profile.model ?? defaults[driver] ?? "default";
  const slug = model;
  let config: Record<string, unknown> = {};

  const wire = (...wanted: ModelWire[]) => {
    const found = first(gateway!.wires, ...wanted);
    if (!found) throw new Error(`${label} and this model connection share no protocol.`);
    return found;
  };
  if (gateway && !profile.model)
    throw new Error("A profile with a model connection needs a model.");
  if (gateway) environment[KEY] = gateway.key;

  switch (harness) {
    case "claude":
      Object.assign(environment, {
        DISABLE_AUTOUPDATER: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      });
      if (gateway) {
        wire("anthropic-messages");
        Object.assign(environment, {
          ANTHROPIC_BASE_URL: root!,
          ANTHROPIC_AUTH_TOKEN: gateway.key,
          // The gateway serves the profile's models only, also for side work and subagents.
          ANTHROPIC_DEFAULT_HAIKU_MODEL: slug,
          ANTHROPIC_DEFAULT_SONNET_MODEL: slug,
          ANTHROPIC_DEFAULT_OPUS_MODEL: slug,
          CLAUDE_CODE_SUBAGENT_MODEL: slug,
        });
      }
      break;
    case "codex": {
      config = { setupMode: "existing" };
      if (gateway) {
        wire("openai-responses");
        const provider = `{name="Lictory Shift",base_url=${JSON.stringify(`${root}/v1`)},wire_api="responses",env_key="${KEY}",requires_openai_auth=false,supports_websockets=false}`;
        config.launchArgs = ['model_provider="shift"', `model_providers.shift=${provider}`]
          .map((value) => `-c ${JSON.stringify(value)}`)
          .join(" ");
      }
      break;
    }
    case "copilot":
      config = { source: "local", commandPath: "copilot", commandArgs: ["--acp", "--stdio"] };
      environment.COPILOT_AUTO_UPDATE = "false";
      // Copilot chooses its model itself, from this.
      if (profile.model) environment.COPILOT_MODEL = profile.model;
      model = "default";
      if (gateway) {
        const chosen = wire("openai-responses", "openai-chat", "anthropic-messages");
        const anthropic = chosen === "anthropic-messages";
        Object.assign(environment, {
          COPILOT_OFFLINE: "true",
          COPILOT_PROVIDER_TYPE: anthropic ? "anthropic" : "openai",
          COPILOT_PROVIDER_BASE_URL: anthropic ? root! : `${root}/v1`,
          COPILOT_PROVIDER_API_KEY: gateway.key,
          ...(!anthropic && {
            COPILOT_PROVIDER_WIRE_API: chosen === "openai-responses" ? "responses" : "completions",
          }),
        });
      }
      break;
    case "opencode":
      if (gateway) {
        const chosen = wire("openai-chat", "openai-responses", "anthropic-messages");
        model = `shift/${slug}`;
        environment.OPENCODE_CONFIG_CONTENT = JSON.stringify({
          $schema: "https://opencode.ai/config.json",
          autoupdate: false,
          share: "disabled",
          enabled_providers: ["shift"],
          model,
          small_model: model,
          provider: {
            shift: {
              name: "Lictory Shift",
              npm: {
                "openai-chat": "@ai-sdk/openai-compatible",
                "openai-responses": "@ai-sdk/openai",
                "anthropic-messages": "@ai-sdk/anthropic",
              }[chosen],
              options: { baseURL: `${root}/v1`, apiKey: `{env:${KEY}}` },
              models: { [slug]: { name: slug } },
            },
          },
        });
      } else
        environment.OPENCODE_CONFIG_CONTENT = JSON.stringify({
          $schema: "https://opencode.ai/config.json",
          autoupdate: false,
          share: "disabled",
        });
      break;
    case "pi":
      environment.PI_SKIP_VERSION_CHECK = "1";
      if (gateway) {
        const chosen = wire("openai-chat", "openai-responses", "anthropic-messages");
        model = `shift/${slug}`;
        files.push({
          path: ".pi/agent/models.json",
          text: JSON.stringify({
            providers: {
              shift: {
                baseUrl: chosen === "anthropic-messages" ? root : `${root}/v1`,
                api: chosen === "openai-chat" ? "openai-completions" : chosen,
                // Pi has read this field both as a value and as a variable's name; a value works in all versions.
                apiKey: gateway.key,
                models: [{ id: slug }],
              },
            },
          }),
        });
      }
      break;
    case "antigravity":
      if (environment.GEMINI_API_KEY)
        config = { authMethod: "gemini-api-key", apiKey: environment.GEMINI_API_KEY };
      break;
    case "acp": {
      const [commandPath, ...commandArgs] = profile.command ?? [];
      if (!commandPath) throw new Error("This profile has no command to start its agent.");
      config = { source: "local", commandPath, commandArgs };
      break;
    }
    case "kiro":
    case "grok":
      break;
  }
  const known = harness !== "copilot" && model !== "default" && model !== "auto";
  return {
    settings: {
      providerInstances: {
        // The engine turns these on by itself when they are not mentioned.
        codex: { driver: "codex", enabled: false },
        claudeAgent: { driver: "claudeAgent", enabled: false },
        [driver]: {
          driver,
          enabled: true,
          config: { ...config, enabled: true, ...(known && { customModels: [model] }) },
        },
      },
      defaultRuntimeMode: profile.runtimeMode,
      enableProviderUpdateChecks: false,
      autoUpdateProviders: false,
      enableAgentBrowserAccess: false,
      enablePreviewTunnel: false,
      promptSuggestionsEnabled: false,
      keepAwakeWhileAgentsWork: false,
      sidebarAutoSettleAfterDays: null,
      agentFeedback: { mode: "off" },
    },
    environment,
    files,
    selection: {
      instanceId: driver,
      model,
      options: Object.entries(profile.options).map(([id, value]) => ({ id, value })),
    },
  };
}
