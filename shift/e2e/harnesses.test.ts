import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { assignedEnvironment } from "@lictory/shift-contracts/environment";
import type { ModelWire } from "@lictory/shift-contracts/profiles";
import type { Assignment } from "@lictory/shift-contracts/node-protocol";
import { readConfig } from "@lictory/shift-node/config";
import { Egress } from "@lictory/shift-node/egress";
import { Engine, type Result } from "@lictory/shift-node/engine/engine";
import { redactor } from "@lictory/shift-node/redact";
import { NPM_REGISTRY } from "@lictory/shift-contracts/agent-versions";
import { due } from "@lictory/shift-hub/domain/agent-versions";
import { listVersions, readVersion } from "@lictory/shift-hub/domain/registry";
import { checkHosts } from "@lictory/shift-hub/gateway/hosts";
import { containerHost } from "@lictory/shift-node/sandbox/container";
import { afterAll, describe, expect, test } from "vitest";

/** The engine image, from `node deploy/engine/build.ts`. The agents are the real ones that machines get now. */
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
    if (!image) return;
    await host.sweep();
    for (const name of await host.agents!.list()) await host.agents!.remove(name);
  }, 60_000);

  test.each(cases)(
    "%s over %s",
    async (harness, wire, model) => {
      const found = await listVersions(NPM_REGISTRY, harness);
      const { version, publishedAt } = due(found)!;
      const release = await readVersion(NPM_REGISTRY, harness, version);
      await host.agents!.install({ id: harness, ...release, publishedAt }, NPM_REGISTRY, "");
      // Where a hub on the same machine is: only the way out of the sandbox leads there.
      const provider = spawn(
        process.execPath,
        [fileURLToPath(new URL("provider.mjs", import.meta.url))],
        {
          stdio: ["ignore", "pipe", "inherit"],
        },
      );
      const lines = createInterface(provider.stdout);
      const [port] = (await once(lines, "line")) as [string];
      const asked: { path: string; model: string | null; key: string; body: object }[] = [];
      lines.on("line", (line) => asked.push(JSON.parse(line)));
      const hub = `http://127.0.0.1:${port}/gateway`;
      const refused: string[] = [];
      const egress = new Egress({ mode: "allowlist", allow: [], project: null, hub }, (target) =>
        refused.push(target),
      );
      const sandbox = await host.open(randomBytes(8).toString("hex"), egress, undefined, [
        { id: harness, version },
      ]);
      await sandbox.run(["git", "init", "--quiet"]);
      const events: unknown[] = [];
      const engine = new Engine({
        sandbox,
        redact: redactor(KEY),
        emit: (type, data) => !!events.push({ type, ...data }),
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
          gateway: { baseUrl: hub, key: KEY, wires: [wire], hostsLimited: true },
          environment: {},
          helpers: [],
        },
        environment: assignedEnvironment.parse({}),
      } as unknown as Assignment;
      const timer = setTimeout(() => over.reject(new Error("No answer.")), 75_000);
      try {
        await engine.start(work, "Say hello.", {}, new AbortController().signal);
        const result = await over.promise;
        expect(result).toEqual({ outcome: "completed", error: null });
        expect(engine.summary).toContain("Hello from the gateway.");
        expect(asked.length).toBeGreaterThan(0);
        for (const { key } of asked) expect(key).toBe(KEY);
        for (const a of asked) if (a.model) expect(a.model).toBe(model);
        // Where hosts are limited the gateway passes only shapes it knows, and these have to be among them.
        for (const { body, model } of asked)
          if (model) checkHosts(Buffer.from(JSON.stringify(body)), wire, true);
        // The gateway counts these calls. The node counting them, too, would charge them twice.
        expect(engine.usage).toBeNull();
      } catch (error) {
        console.log(
          harness,
          JSON.stringify(events).slice(-2500),
          "\nasked:",
          JSON.stringify(asked).slice(-1500),
          "\nrefused:",
          refused.join(" "),
          "\nengine:",
          sandbox.output().slice(-2500),
        );
        throw error;
      } finally {
        clearTimeout(timer);
        await engine.stop();
        await sandbox.destroy();
        egress.close();
        provider.kill();
      }
    },
    180_000,
  );
});
