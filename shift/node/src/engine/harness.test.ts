import type { Assignment } from "@lictory/shift-contracts/node-protocol";
import { harnesses, type Harness } from "@lictory/shift-contracts/profiles";
import { expect, test } from "vitest";
import { harnessSetup } from "./harness.ts";

const KEY = "gateway-key-0123456789";
const profile = (over: Partial<Assignment["profile"]>): Assignment["profile"] => ({
  harness: "claude",
  model: "some-model",
  options: {},
  runtimeMode: "approval-required",
  command: null,
  gateway: null,
  environment: {},
  ...over,
});
const gateway = (...wires: NonNullable<Assignment["profile"]["gateway"]>["wires"]) => ({
  baseUrl: "https://shift.example.test/gateway",
  key: KEY,
  wires,
});

test("only the profile's harness is on, with the profile's permissions", () => {
  for (const harness of Object.keys(harnesses) as Harness[]) {
    const { settings, selection } = harnessSetup(profile({ harness, command: ["agent", "--acp"] }));
    const instances = settings.providerInstances as Record<string, { enabled: boolean }>;
    expect(Object.keys(instances).filter((id) => instances[id]!.enabled)).toEqual([
      selection.instanceId,
    ]);
    expect(settings.defaultRuntimeMode).toBe("approval-required");
  }
});

test("the gateway's key is in no setting of the engine", () => {
  const wires = ["anthropic-messages", "openai-responses", "openai-chat"] as const;
  for (const harness of ["claude", "codex", "copilot", "opencode", "pi"] as const) {
    const { settings, environment } = harnessSetup(
      profile({ harness, gateway: gateway(...wires) }),
    );
    expect(JSON.stringify(settings)).not.toContain(KEY);
    expect(Object.values(environment)).toContain(KEY);
  }
});

test("a profile that cannot work is refused before anything starts", () => {
  expect(() => harnessSetup(profile({ gateway: gateway("openai-chat") }))).toThrow();
  expect(() =>
    harnessSetup(profile({ gateway: gateway("anthropic-messages"), model: null })),
  ).toThrow();
  expect(() => harnessSetup(profile({ harness: "acp", command: null }))).toThrow();
});
