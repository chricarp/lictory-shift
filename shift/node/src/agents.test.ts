import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Agents } from "./agents.ts";
import { Broken, nameOf, type AgentStore } from "./sandbox/agent-volumes.ts";

let folder: string;
beforeEach(() => (folder = mkdtempSync(join(tmpdir(), "shift-agents-"))));
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const versionOf = (version: string) => ({
  id: "claude" as const,
  version,
  integrity: "sha512-" + "A".repeat(86) + "==",
  publishedAt: new Date(0).toISOString(),
  parts: [],
});
const order = (...versions: string[]) => ({
  registry: "https://npm.example.test",
  versions: versions.map(versionOf),
});
async function open(there: string[] = [], changed = () => {}) {
  const volumes = new Set(there);
  const inUse = new Set<string>();
  const fails = new Map<string, Error>();
  const installs: string[] = [];
  const store: AgentStore = {
    list: async () => [...volumes],
    async install(wanted) {
      const name = nameOf(wanted);
      installs.push(name);
      if (fails.has(name)) throw fails.get(name)!;
      volumes.add(name);
    },
    remove: async (name) => volumes.delete(name),
  };
  const agents = new Agents({
    store,
    file: join(folder, "agents.json"),
    inUse: () => inUse,
    changed,
  });
  await agents.open();
  return {
    agents,
    volumes,
    inUse,
    fails,
    installs,
    async told(...versions: string[]) {
      agents.order(order(...versions), true);
      await vi.waitFor(() =>
        expect(agents.report.every((c) => c.state !== "installing")).toBe(true),
      );
      await new Promise((done) => setTimeout(done, 20));
      return Object.fromEntries(agents.report.map((c) => [c.version, c.state]));
    },
  };
}

test("a machine holds what the hub names and nothing else", async () => {
  const m = await open();
  expect(await m.told("1.1.0", "1.0.0")).toEqual({ "1.1.0": "ready", "1.0.0": "ready" });
  expect(m.installs).toEqual(["claude@1.1.0", "claude@1.0.0"]);
  expect(await m.told("1.1.0")).toEqual({ "1.1.0": "ready" });
  expect([...m.volumes]).toEqual(["claude@1.1.0"]);
});

test("a version that a job uses stays until the job is over", async () => {
  const m = await open();
  await m.told("1.0.0");
  m.inUse.add("claude@1.0.0");
  expect(await m.told("1.1.0")).toEqual({ "1.1.0": "ready", "1.0.0": "ready" });
  m.inUse.clear();
  expect(await m.told("1.1.0")).toEqual({ "1.1.0": "ready" });
});

test("a broken version is said to be so once, and one that was not reached is tried again", async () => {
  const m = await open();
  m.fails.set("claude@1.0.0", new Broken("It does not start."));
  m.fails.set("claude@1.1.0", new Error("No route."));
  await m.told("1.0.0", "1.1.0");
  await m.told("1.0.0", "1.1.0");
  expect(m.installs).toEqual(["claude@1.0.0", "claude@1.1.0"]);
  expect(m.agents.report).toMatchObject([
    { version: "1.0.0", state: "failed", error: "It does not start." },
    { version: "1.1.0", state: "failed", error: "No route.", unreached: true },
  ]);
  expect(m.agents.report[0]!.unreached).toBeUndefined();
  // Soon after the first time, then with longer breaks.
  const clock = vi.spyOn(performance, "now");
  const at = performance.now();
  clock.mockReturnValue(at + 61_000);
  await m.told("1.0.0", "1.1.0");
  expect(m.installs).toHaveLength(3);
  clock.mockReturnValue(at + 5 * 60_000);
  await m.told("1.0.0", "1.1.0");
  expect(m.installs).toHaveLength(3);
  m.fails.clear();
  clock.mockReturnValue(at + 12 * 60_000);
  expect(await m.told("1.0.0", "1.1.0")).toEqual({ "1.0.0": "failed", "1.1.0": "ready" });
  vi.restoreAllMocks();
});

test("what a killed node left half installed is not taken for whole", async () => {
  const first = await open();
  await first.told("1.0.0");
  const next = await open(["claude@1.0.0", "claude@1.1.0"]);
  expect(next.agents.report).toEqual([{ id: "claude", version: "1.0.0", state: "ready" }]);
  expect([...next.volumes]).toEqual(["claude@1.0.0"]);
  expect(JSON.parse(readFileSync(join(folder, "agents.json"), "utf8"))).toEqual(["claude@1.0.0"]);
});

test("one that is installed again is not whole until it is done", async () => {
  await (await open()).told("1.0.0");
  // Somebody deleted it while the node was away. It begins again, and is killed on the way.
  await open([]);
  const after = await open(["claude@1.0.0"]);
  expect(after.agents.report).toEqual([]);
});

test("one that somebody deleted is installed again", async () => {
  const m = await open();
  await m.told("1.0.0");
  m.volumes.clear();
  expect(await m.told("1.0.0")).toEqual({ "1.0.0": "ready" });
  expect(m.installs).toHaveLength(2);
});

test("without room nothing is installed, and what nobody wants still goes", async () => {
  const m = await open();
  await m.told("1.0.0");
  m.agents.order(order("1.1.0"), false);
  await vi.waitFor(() => expect(m.agents.report).toEqual([]));
  expect(m.installs).toEqual(["claude@1.0.0"]);
});

test("a version that is taken back as it fails is tried when somebody asks for it again", async () => {
  const m = await open([], () => {
    if (m.agents.report.some((c) => c.state === "failed")) m.agents.order(order("1.0.0"), true);
  });
  m.fails.set("claude@1.1.0", new Broken("It does not start."));
  expect(await m.told("1.0.0", "1.1.0")).toEqual({ "1.0.0": "ready" });
  m.fails.clear();
  expect(await m.told("1.0.0", "1.1.0")).toEqual({ "1.0.0": "ready", "1.1.0": "ready" });
});
