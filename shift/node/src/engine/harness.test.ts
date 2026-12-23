import type { Assignment } from "@lictory/shift-contracts/node-protocol";
import { harnesses, type Harness } from "@lictory/shift-contracts/profiles";
import { assignedEnvironment } from "@lictory/shift-contracts/environment";
import { expect, test } from "vitest";
import { agentSetup, harnessSetup } from "./harness.ts";

const KEY = "gateway-key-0123456789";
const profile = (over: Partial<Assignment["profile"]>): Assignment["profile"] => ({
  harness: "claude",
  model: "some-model",
  options: {},
  runtimeMode: "auto-accept-edits",
  command: null,
  gateway: null,
  environment: {},
  helpers: [],
  ...over,
});
const nothing = assignedEnvironment.parse({});
const gateway = (...wires: NonNullable<Assignment["profile"]["gateway"]>["wires"]) => ({
  baseUrl: "https://shift.example.test/gateway",
  key: KEY,
  wires,
});

test("only the profile's harness is on, with the profile's permissions", () => {
  for (const harness of Object.keys(harnesses) as Harness[]) {
    const { settings, selection } = harnessSetup(
      profile({ harness, command: ["agent", "--acp"] }),
      nothing,
    );
    const instances = settings.providerInstances as Record<string, { enabled: boolean }>;
    expect(Object.keys(instances).filter((id) => instances[id]!.enabled)).toEqual([
      selection.instanceId,
    ]);
    expect(settings.defaultRuntimeMode).toBe("auto-accept-edits");
  }
});

test("each helper is an instance of its own, with its own key and nobody else's", () => {
  const helper = (id: string, harness: Harness, key: string) => ({
    ...profile({ harness }),
    id,
    name: `Helper ${id}`,
    gateway: { ...gateway("openai-chat", "openai-responses", "anthropic-messages"), key },
  });
  const { settings, helpers, files } = harnessSetup(
    profile({
      gateway: gateway("anthropic-messages"),
      helpers: [
        helper("a", "claude", "key-of-a"),
        helper("b", "pi", "key-of-b"),
        helper("c", "pi", "key-of-c"),
      ],
    }),
    nothing,
  );
  const instances = settings.providerInstances as Record<string, { enabled: boolean }>;
  const holding = (key: string) =>
    Object.keys(instances).filter((id) => JSON.stringify(instances[id]).includes(key));
  expect(holding(KEY)).toEqual(["claudeAgent"]);
  expect(holding("key-of-a")).toHaveLength(1);
  expect(helpers.get(holding("key-of-a")[0]!)!.name).toBe("Helper a");
  // Pi reads one file for both.
  const { providers } = JSON.parse(files.find((f) => f.path.endsWith("models.json"))!.text);
  expect(Object.values(providers)).toMatchObject([{ apiKey: "key-of-b" }, { apiKey: "key-of-c" }]);
});

test("the project's tools get the secrets they name, and only those the agent may read", () => {
  const environment = (scope: string) =>
    assignedEnvironment.parse({
      mcpServers: {
        tickets: { url: "https://mcp.example.test", headers: { "x-key": "k ${TOKEN}" } },
      },
      secrets: [{ name: "TOKEN", value: "s3cret", scope }],
      skills: [{ name: "release", text: "# How we release\nTag it." }],
    });
  const { settings, files } = harnessSetup(profile({}), environment("agent"));
  expect(settings.mcpServers).toMatchObject({
    tickets: { transport: { type: "http", headers: [{ name: "x-key", value: "k s3cret" }] } },
  });
  expect(files.map((f) => f.path)).toContain(".claude/skills/release/SKILL.md");
  expect(() => harnessSetup(profile({}), environment("setup"))).toThrow("TOKEN");
});

test("only a trusted server's tools run without asking a person", () => {
  const settings = (trusted: string[]) =>
    harnessSetup(profile({}), assignedEnvironment.parse({ trusted })).files.find(
      (f) => f.path === ".claude/settings.json",
    )?.text;
  expect(JSON.parse(settings(["lictory"])!)).toEqual({ permissions: { allow: ["mcp__lictory"] } });
  expect(settings([])).toBeUndefined();
});

test("a profile that cannot work is refused before anything starts", () => {
  expect(() => agentSetup(profile({ gateway: gateway("openai-chat") }), "x")).toThrow();
  expect(() =>
    agentSetup(profile({ gateway: gateway("anthropic-messages"), model: null }), "x"),
  ).toThrow();
  expect(() => agentSetup(profile({ harness: "acp", command: null }), "x")).toThrow();
});
