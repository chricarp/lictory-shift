import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ModelWire } from "@lictory/shift-contracts/profiles";
import type { Assignment } from "@lictory/shift-contracts/node-protocol";
import { readConfig } from "@lictory/shift-node/config";
import { Engine, type Result } from "@lictory/shift-node/engine/engine";
import { redactor } from "@lictory/shift-node/redact";
import { containerHost } from "@lictory/shift-node/sandbox/container";
import { afterAll, describe, expect, test } from "vitest";

/** The engine image, from `node deploy/engine/build.ts`. Its agents are the real ones. */
const image = process.env.SHIFT_E2E_IMAGE;
const KEY = "gateway-key-of-this-attempt-0123456789";
const cases: [Assignment["profile"]["harness"], ModelWire, string][] = [
  ["claude", "anthropic-messages", "claude-opus-5-5"],
  ["codex", "openai-responses", "gpt-6.3-astra"],
  ["copilot", "openai-responses", "gpt-6.3-astra"],
  ["opencode", "openai-chat", "some-model"],
  ["pi", "openai-chat", "some-model"],
];

describe.skipIf(!image)("agents reach their model only through the gateway", () => {
  const host = containerHost({
    nodeId: `test-${randomBytes(4).toString("hex")}`,
    config: readConfig({
      SHIFT_URL: "http://127.0.0.1:1",
      SHIFT_NODE_IMAGE: image,
      SHIFT_NODE_MEMORY_MB: "2500",
      SHIFT_NODE_CPUS: "2",
    }),
  });
  afterAll(async () => {
    if (image) await host.sweep();
  }, 60_000);

  test.each(cases)(
    "%s over %s",
    async (harness, wire, model) => {
      const sandbox = await host.open(randomBytes(8).toString("hex"));
      let log = "";
      const provider = sandbox
        .run(
          [
            "node",
            "--input-type=module",
            "-e",
            readFileSync(new URL("provider.mjs", import.meta.url), "utf8"),
          ],
          {
            onOutput: (text) => (log += text),
          },
        )
        .catch(() => {});
      await sandbox.run(["git", "init", "--quiet"]);
      const events: unknown[] = [];
      const engine = new Engine({
        sandbox,
        redact: redactor(KEY),
        emit: (type, data) => events.push({ type, ...data }),
      });
      const over = Promise.withResolvers<Result>();
      engine.onIdle = over.resolve;
      engine.onLost = over.reject;
      const work = {
        job: { name: "PAY-1", title: "Say hello" },
        profile: {
          harness,
          model,
          options: {},
          runtimeMode: "full-access",
          command: null,
          gateway: { baseUrl: "http://127.0.0.1:9999/gateway", key: KEY, wires: [wire] },
          environment: {},
        },
      } as unknown as Assignment;
      const timer = setTimeout(() => over.reject(new Error("No answer.")), 75_000);
      try {
        await engine.start(work, "Say hello.", {}, new AbortController().signal);
        const result = await over.promise;
        expect(result).toEqual({ outcome: "completed", error: null });
        expect(engine.summary).toContain("Hello from the gateway.");
        const asked = log
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as { path: string; model: string | null; key: string });
        expect(asked.length).toBeGreaterThan(0);
        for (const { key } of asked) expect(key).toBe(KEY);
        for (const a of asked) if (a.model) expect(a.model).toBe(model);
        // Copilot tells the engine nothing about tokens. The gateway counts them.
        if (harness !== "copilot") expect(engine.usage?.inputTokens).toBeGreaterThan(0);
      } catch (error) {
        console.log(
          harness,
          JSON.stringify(events).slice(-2500),
          "\nprovider:",
          log.slice(-1500),
          "\nengine:",
          sandbox.output().slice(-2500),
        );
        throw error;
      } finally {
        clearTimeout(timer);
        await engine.stop();
        await sandbox.destroy();
        await provider;
      }
    },
    120_000,
  );
});
