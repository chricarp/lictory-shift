import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileLink } from "@lictory/shift-contracts/files";
import type { Assignment } from "@lictory/shift-contracts/node-protocol";
import { expect, test, vi } from "vitest";
import { Attempt } from "./attempt.ts";
import { readConfig } from "./config.ts";
import { Mirrors } from "./git.ts";
import { HubError, type AttemptHub } from "./hub.ts";
import { Lease } from "./lease.ts";
import { reason } from "./log.ts";
import { processHost } from "./sandbox/process.ts";
import type { SandboxHost } from "./sandbox/sandbox.ts";
import { folder, repository } from "./test/host.ts";

/** Processes are found by it on the whole machine, where the same test may run twice. */
const ID = `att-${process.pid}`;
type Finish = Parameters<AttemptHub["finish"]>[0];

/** One attempt with a hub that only takes notes. */
function attempt(over: {
  setup?: string;
  prompt?: string;
  deadlineMs?: number;
  environment?: Record<string, string>;
  secrets?: Assignment["environment"]["secrets"];
  hub?: Partial<AttemptHub>;
  host?: (host: SandboxHost) => SandboxHost;
}) {
  const repo = repository();
  const dir = folder();
  const said: { type: string; data: Record<string, unknown> }[] = [];
  const ends: (["finish", Finish] | ["release", string])[] = [];
  const hub: AttemptHub = {
    start: async () => ({}),
    gitCredential: async () => null,
    events: async ({ events }) => {
      said.push(...(events as typeof said));
      return { acked: events.at(-1)!.seq };
    },
    inputs: async () => ({ inputs: [] }),
    finish: async (body) => void ends.push(["finish", body]),
    release: async (body) => void ends.push(["release", body.reason]),
    diff: async () => ({}),
    keepWork: async () => ({}),
    keptWork: async () => Buffer.alloc(0),
    file: async () => Buffer.alloc(0),
    keepSession: async () => ({}),
    keptSession: async () => Buffer.alloc(0),
    ...over.hub,
  };
  const lease = new Lease(performance.now(), 60_000);
  const host = processHost({
    dir: join(dir, "attempts"),
    nodeId: "n",
    engine: join(dir, "no-engine.mjs"),
  });
  const running = new Attempt({
    hub,
    lease,
    host: over.host?.(host) ?? host,
    config: readConfig({ SHIFT_URL: "http://127.0.0.1:1", SHIFT_NODE_DIR: dir }),
    mirrors: new Mirrors(join(dir, "mirrors")),
    assignment: {
      attemptId: ID,
      leaseToken: "lease-token",
      generation: 1,
      inputCursor: 0,
      // A clock that is wrong by days says nothing about the time a job has.
      deadline: new Date(0).toISOString(),
      maxSeconds: (over.deadlineMs ?? 60_000) / 1000,
      job: {
        id: "job1",
        name: "PAY-1",
        title: "Pay",
        prompt: over.prompt ?? "Do it.",
        interactive: false,
        readOnly: false,
      },
      repository: {
        cloneUrl: repo.url,
        baseBranch: "main",
        branch: "shift/pay-1",
        resumeRef: null,
        setupCommand: over.setup ?? null,
      },
      profile: {
        harness: "acp",
        command: ["agent"],
        model: null,
        options: {},
        runtimeMode: "full-access",
        gateway: null,
        environment: over.environment ?? {},
        helpers: [],
      },
      environment: {
        trusted: [],
        services: [],
        secrets: over.secrets ?? [],
        mcpServers: {},
        skills: [],
        image: null,
      },
    } as unknown as Assignment,
  });
  return { running, lease, said, ends, sandbox: join(dir, `attempts/${ID}`), repo };
}

test("a setup command that fails ends the job and shows its output without secrets", async () => {
  const a = attempt({
    setup: "echo $((40 + 2)) the-provider-key; exit 3",
    environment: { PROVIDER_KEY: "the-provider-key" },
  });
  await a.running.run();
  expect(a.ends).toMatchObject([["finish", { outcome: "failed", pushed: null }]]);
  const command = a.said.findLast((e) => e.type === "command")!;
  expect(command.data).toMatchObject({ exitCode: 3, status: "failed" });
  expect(command.data.output).toContain("42 [redacted]");
  expect(a.repo.has("refs/lictory-shift")).toBe("");
  expect(existsSync(a.sandbox)).toBe(false);
});

test("the time limit ends whatever runs, and the job with it", async () => {
  const a = attempt({ setup: "sleep 120", deadlineMs: 1500 });
  const started = Date.now();
  await a.running.run();
  expect(Date.now() - started).toBeLessThan(15_000);
  expect(a.ends).toMatchObject([["finish", { outcome: "failed" }]]);
});

test("a machine that cannot do the job gives it back", async () => {
  // The engine is missing: another node may have it.
  const a = attempt({});
  await a.running.run();
  expect(a.ends).toMatchObject([["release", expect.any(String)]]);
  expect(a.running.problem).not.toBeNull();
});

test("files of a message are in the sandbox before the agent starts, and only this job's", async () => {
  const picture = Buffer.from([0x89, 0, 255, 10]);
  const asked: string[] = [];
  let found: Buffer | null = null;
  const a = attempt({
    prompt: `${fileLink("job1", { id: "fil1", name: "wrong-page.png" })} ${fileLink("job2", { id: "fil2", name: "other.png" })}`,
    hub: {
      file: async (id) => {
        asked.push(id);
        return picture;
      },
    },
    host: (host) => ({
      ...host,
      async open(...given) {
        const sandbox = await host.open(...given);
        return {
          ...sandbox,
          async start(...args) {
            found = readFileSync(join(sandbox.paths.root, "files/fil1/wrong-page.png"));
            return sandbox.start(...args);
          },
        };
      },
    }),
  });
  await a.running.run();
  expect(found).toEqual(picture);
  expect(asked).toEqual(["fil1"]);
});

test("after its lease is lost an attempt tells the hub nothing", async () => {
  const a = attempt({
    setup: "sleep 120",
    hub: {
      start: async () => {
        throw new HubError("lease_lost", "Gone.");
      },
    },
  });
  await a.running.run();
  expect(a.ends).toEqual([]);
  expect(a.lease.signal.aborted).toBe(true);
  expect(existsSync(a.sandbox)).toBe(false);
});

test("a sandbox that opens after the attempt is over is removed too", async () => {
  const gate = Promise.withResolvers<void>();
  const a = attempt({
    host: (host) => ({
      ...host,
      async open(id) {
        await gate.promise;
        return host.open(id);
      },
    }),
  });
  const over = a.running.run();
  a.running.release("The node is shutting down.");
  setTimeout(gate.resolve, 300);
  await over;
  expect(a.ends).toEqual([["release", "The node is shutting down."]]);
  expect(existsSync(a.sandbox)).toBe(false);
});

test("an attempt lost before startup opens no sandbox", async () => {
  let opened = false;
  const a = attempt({
    host: (host) => ({
      ...host,
      async open(id) {
        opened = true;
        return host.open(id);
      },
    }),
  });
  a.lease.lose();
  await a.running.run();
  expect(opened).toBe(false);
  expect(a.ends).toEqual([]);
});

test("a sandbox that could not be removed is not forgotten, and an attempt's secrets are", async () => {
  const token = "lease-token";
  const a = attempt({
    host: (host) => ({
      ...host,
      open: async (id) => ({
        ...(await host.open(id)),
        destroy: () => Promise.reject(new Error("Docker is away.")),
      }),
    }),
  });
  expect(reason(token)).not.toContain(token);
  await a.running.run();
  expect(a.running.clean).toBe(false);
  expect(a.running.worked).toBe(false);
  expect(reason(token)).toContain(token);
});

test("the disk an attempt takes is counted, and what hides from it counts most", async () => {
  const a = attempt({ setup: "sleep 120" });
  const over = a.running.run();
  await vi.waitUntil(() => a.said.some((e) => e.type === "command"), { timeout: 10_000 });
  const before = await a.running.diskUse();
  writeFileSync(join(a.sandbox, "workspace/big"), Buffer.alloc(5_000_000, 1));
  expect(await a.running.diskUse()).toBeGreaterThan(before + 4000);
  mkdirSync(join(a.sandbox, "home/hidden"), { mode: 0 });
  expect(await a.running.diskUse()).toBe(Number.MAX_VALUE);
  chmodSync(join(a.sandbox, "home/hidden"), 0o700);
  a.running.release("Done.");
  await over;
});

test("while the hub is away no time runs, and the job goes on when it is back", async () => {
  const a = attempt({ setup: "sleep 2; echo set up", deadlineMs: 1500 });
  const over = a.running.run();
  a.running.freeze(true);
  await vi.waitUntil(() => a.said.some((e) => e.data.output === "set up\n"), { timeout: 10_000 });
  a.running.freeze(false);
  await over;
  // The engine is missing here, which is as far as it gets. Its time limit did not end it.
  expect(a.ends).toMatchObject([["release", expect.any(String)]]);
});
