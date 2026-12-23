import { secretsIn, type AssignedEnvironment } from "@lictory/shift-contracts/environment";
import type { AssignedAgent, Assignment } from "@lictory/shift-contracts/node-protocol";
import { harnesses, type Harness, type ModelWire } from "@lictory/shift-contracts/profiles";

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

type File = { path: string; text: string };
type Selection = {
  instanceId: string;
  model: string;
  options: { id: string; value: string | boolean }[];
};
type Agent = {
  /** The engine's provider instance: its harness with its own way to its model. */
  instance: Record<string, unknown>;
  environment: Record<string, string>;
  files: File[];
  selection: Selection;
};
export type Setup = {
  settings: Record<string, unknown>;
  /** Files the agents read, below the attempt's home. */
  files: File[];
  selection: Selection;
  /** What a helper is called in the job, by the instance its threads run on. */
  helpers: Map<string, { name: string; metered: boolean }>;
  /** Added to the first message. */
  briefing: string | null;
};

const KEY = "SHIFT_GATEWAY_KEY";
const first = (wires: ModelWire[], ...wanted: ModelWire[]) => wanted.find((w) => wires.includes(w));

/** What one agent of the job needs to start and to reach its model. */
export function agentSetup(profile: AssignedAgent, instanceId: string, name?: string): Agent {
  const { harness, gateway } = profile;
  const { driver, label } = harnesses[harness];
  const files: File[] = [];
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
        config.launchArgs = [
          'model_provider="shift"',
          `model_providers.shift=${provider}`,
          // It offers this one with every request, and the gateway would refuse them all.
          ...(gateway.hostsLimited ? ['web_search="disabled"'] : []),
        ]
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
        // Pi keeps its settings in one file for all its instances.
        const provider = instanceId === "pi" ? "shift" : instanceId;
        model = `${provider}/${slug}`;
        files.push({
          path: ".pi/agent/models.json",
          text: JSON.stringify({
            providers: {
              [provider]: {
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
    instance: {
      driver,
      enabled: true,
      ...(name && { displayName: name }),
      environment: Object.entries(environment).map(([name, value]) => ({
        name,
        value,
        sensitive: true,
      })),
      config: { ...config, enabled: true, ...(known && { customModels: [model] }) },
    },
    environment,
    files,
    selection: {
      instanceId,
      model,
      options: Object.entries(profile.options).map(([id, value]) => ({ id, value })),
    },
  };
}

/** The project's tools as the engine's settings name them, each with the secrets it refers to. */
function mcpServers({ mcpServers, secrets }: AssignedEnvironment) {
  const known = new Map(secrets.filter((s) => s.scope === "agent").map((s) => [s.name, s.value]));
  const fill = (text: string) => {
    const missing = secretsIn(text).find((name) => !known.has(name));
    if (missing) throw new Error(`An MCP server of this project needs the secret ${missing}.`);
    return text.replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (_, name: string) => known.get(name)!);
  };
  const variables = (all: Record<string, string>) =>
    Object.entries(all).map(([name, value]) => ({ name, value: fill(value), sensitive: true }));
  return Object.fromEntries(
    Object.entries(mcpServers).map(([name, server]) => [
      name,
      {
        enabled: true,
        transport:
          "url" in server
            ? { type: "http", url: fill(server.url), headers: variables(server.headers) }
            : {
                type: "stdio",
                command: server.command[0],
                args: server.command.slice(1).map(fill),
                env: variables(server.environment),
              },
      },
    ]),
  );
}

/** Skills where the agents look for a user's own. */
const skillFolders = [".claude/skills", ".agents/skills"];
const skillText = (name: string, text: string) =>
  // An agent finds a skill by its description, so one is made when the text has no head of its own.
  text.startsWith("---\n")
    ? text
    : `---\nname: ${name}\ndescription: ${JSON.stringify(
        text
          .split("\n")
          .find((l) => l.trim())!
          .replace(/^#+\s*/, "")
          .slice(0, 300),
      )}\n---\n\n${text}`;

/** Turns a job's agents and its project's tools into the engine's settings. */
export function harnessSetup(
  profile: Assignment["profile"],
  environment: AssignedEnvironment,
): Setup {
  const { driver } = harnesses[profile.harness];
  const lead = agentSetup(profile, driver);
  const helpers = profile.helpers.map((h, i) => ({
    ...h,
    ...agentSetup(h, `helper${i + 1}`, h.name),
  }));
  const files = new Map<string, string>();
  for (const { path, text } of [lead, ...helpers].flatMap((a) => a.files)) {
    const before = files.get(path);
    const providers = (json: string) =>
      (JSON.parse(json) as { providers: Record<string, unknown> }).providers;
    files.set(
      path,
      before ? JSON.stringify({ providers: { ...providers(before), ...providers(text) } }) : text,
    );
  }
  for (const { name, text } of environment.skills)
    for (const folder of skillFolders)
      files.set(`${folder}/${name}/SKILL.md`, skillText(name, text));
  if (environment.trusted.length)
    files.set(
      ".claude/settings.json",
      JSON.stringify({ permissions: { allow: environment.trusted.map((s) => `mcp__${s}`) } }),
    );
  return {
    settings: {
      providerInstances: {
        // The engine turns these on by itself when they are not mentioned.
        codex: { driver: "codex", enabled: false },
        claudeAgent: { driver: "claudeAgent", enabled: false },
        [driver]: lead.instance,
        ...Object.fromEntries(helpers.map((h) => [h.selection.instanceId, h.instance])),
      },
      mcpServers: mcpServers(environment),
      defaultRuntimeMode: profile.runtimeMode,
      enableProviderUpdateChecks: false,
      autoUpdateProviders: false,
      enableAgentBrowserAccess: false,
      enablePreviewTunnel: false,
      promptSuggestionsEnabled: false,
      keepAwakeWhileAgentsWork: false,
      sidebarAutoSettleAfterDays: null,
      // What an earlier attempt was cut off from goes on with what Shift says about it.
      continueThreadsAfterServerUpdate: false,
      agentFeedback: { mode: "off" },
    },
    files: [...files].map(([path, text]) => ({ path, text })),
    selection: lead.selection,
    helpers: new Map(
      helpers.map((h) => [h.selection.instanceId, { name: h.name, metered: h.gateway !== null }]),
    ),
    briefing: helpers.length
      ? `<helpers>\nYou may hand parts of this job to these agents with \`delegate_task\`:\n${helpers
          .map(
            (h) =>
              `- ${h.name}: ${harnesses[h.harness].label}${h.model ? `, ${h.model}` : ""}. target: ${JSON.stringify({ providerInstanceId: h.selection.instanceId, model: h.selection.model })}`,
          )
          .join("\n")}\n</helpers>`
      : null,
  };
}
