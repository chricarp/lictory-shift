import type { AgentCopy, CodingTool } from "@lictory/shift-contracts";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeEach, expect, test } from "vitest";
import { agentVersions, job } from "../db/schema.ts";
import { addNode, addOrganization, machine, openWorld } from "../test/world.ts";
import { integrityOf, openRegistry } from "../test/registry.ts";
import { changeAgent, checkNow, checkVersions, lookForVersions } from "./agent-versions.ts";
import { nodeByCredential, readFleet } from "./fleet.ts";
import { startJob } from "./jobs.ts";
import { claim, finished, heartbeat, started } from "./leases.ts";
import { outages } from "./outages.ts";
import { listJobs } from "./views.ts";
import { updateSettings } from "./settings.ts";

const { hub, sql } = await openWorld();
let registry: Awaited<ReturnType<typeof openRegistry>>;
let org: Awaited<ReturnType<typeof addOrganization>>;
const open: (typeof registry)[] = [];
beforeEach(async () => {
  registry = await openRegistry();
  open.push(registry);
  org = await addOrganization(hub);
  await updateSettings(hub, org.owner, { agentRegistry: registry.url });
});
afterAll(() => Promise.all(open.map((r) => r.close())));

const row = async (tool: CodingTool = "claude") =>
  (
    await hub.db
      .select()
      .from(agentVersions)
      .where(
        and(eq(agentVersions.organizationId, org.organizationId), eq(agentVersions.tool, tool)),
      )
  )[0]!;
const view = async (tool: CodingTool = "claude") => {
  const { agents, machines } = await readFleet(hub, org.owner);
  return {
    ...agents.find((a) => a.id === tool)!,
    machines: Object.fromEntries(
      machines.map((m) => [m.name, m.agents.find((a) => a.id === tool)!]),
    ),
  };
};

/** A machine that installs what it is told at once, unless a test says that a version is broken. */
async function join(name: string, { poolId = org.poolId, online = true } = {}) {
  const { credential } = await addNode(hub, org.owner, poolId, { harnesses: [] }, name);
  let agents: AgentCopy[] = [];
  let versions: string[] = [];
  const says: Record<string, Partial<AgentCopy>> = {};
  const self = {
    says,
    async beat() {
      const by = await nodeByCredential(hub, credential);
      const answer = await heartbeat(hub, by, {
        machine: { ...machine, harnesses: [], agents, hostname: name },
        attempts: [],
        lastError: null,
        signIns: [],
      });
      const wanted = answer.agents!.versions.filter((v) => v.id === "claude");
      versions = wanted.map((v) => v.version);
      agents = wanted.map(({ id, version }) => ({
        id,
        version,
        state: "ready" as const,
        ...says[version],
      }));
      return versions;
    },
    async rest() {
      for (let i = 0; i < 4; i++) await self.beat();
      return (await view()).machines[name]!;
    },
    node: () => nodeByCredential(hub, credential),
    async job(outcome: "completed" | "neverBegan" = "completed") {
      const given = await claim(hub, await self.node());
      if (!given) return null;
      const by = await self.node();
      const lease = { leaseToken: given.leaseToken, lastSeq: 0 };
      await started(hub, by, given.attemptId, { ...lease, baseSha: "a".repeat(40) });
      await finished(hub, by, given.attemptId, {
        ...lease,
        outcome: outcome === "completed" ? "completed" : "failed",
        ...(outcome === "neverBegan" && { neverBegan: true }),
        pushed: null,
        usage: null,
        summary: null,
        error: outcome === "completed" ? null : "It said nothing.",
      });
      return given;
    },
  };
  if (online) await self.rest();
  return self;
}
let asks = 0;
const queue = () =>
  startJob(hub, org.owner, { projectId: org.project.id, title: "Work", task: "Work" });
const release = async (version: string, how?: Parameters<typeof registry.publish>[2]) => {
  registry.publish("claude", version, how);
  registry.tag("claude", "latest", version);
  // What a registry said is kept for a minute, by its address.
  asks++;
  await updateSettings(hub, org.owner, { agentRegistry: registry.url + "/".repeat(asks % 99) });
  await checkVersions(hub, org.organizationId, "claude");
};

test("automatic takes what the vendor calls stable, or else its newest once that is two days old", async () => {
  await release("2.1.0", { days: 9 });
  await release("2.1.1", { days: 3 });
  await release("2.1.2", { days: 1 });
  expect(await view()).toMatchObject({ version: "2.1.1", newest: "2.1.2", mode: "automatic" });
  expect(Date.parse((await view()).due!) - Date.now()).toBeCloseTo(86_400_000, -5);

  registry.tag("claude", "stable", "2.1.0");
  await release("2.1.2", { days: 1 });
  expect(await view()).toMatchObject({ version: "2.1.0", newest: "2.1.2", due: null });
});

test("what is deprecated or a preview is never offered", async () => {
  await release("1.0.0");
  registry.publish("claude", "1.1.0", { deprecated: "Broken" });
  registry.publish("claude", "2.0.0-beta.1");
  await release("1.0.0");
  expect(await view()).toMatchObject({ version: "1.0.0", choices: ["1.0.0"] });
});

test("a machine gets the exact version, its integrity and that of the vendor's programs", async () => {
  await release("1.0.0", { parts: ["linux-x64", "linux-arm64", "darwin-arm64"] });
  const { credential } = await addNode(hub, org.owner, org.poolId, { harnesses: [] }, "m");
  const { agents } = await heartbeat(hub, await nodeByCredential(hub, credential), {
    machine: { ...machine, harnesses: [], agents: [] },
    attempts: [],
    lastError: null,
    signIns: [],
  });
  const name = "@anthropic-ai/claude-code";
  expect(agents!.versions).toEqual([
    {
      id: "claude",
      version: "1.0.0",
      publishedAt: expect.any(String),
      integrity: integrityOf(name + "1.0.0"),
      parts: ["linux-x64", "linux-arm64"].map((p) => ({
        name: `${name}-${p}`,
        integrity: integrityOf(`${name}-${p}1.0.0`),
      })),
    },
  ]);
});

test("one machine goes first, and the others follow once a job ended well there", async () => {
  await release("1.0.0");
  const [a, b, c] = [await join("a"), await join("b"), await join("c")];
  expect(await b.rest()).toMatchObject({ version: "1.0.0", state: "current" });
  await queue();
  expect((await a.job())!.agents).toEqual([{ id: "claude", version: "1.0.0" }]);
  await a.beat();

  await release("1.1.0");
  expect(await a.rest()).toMatchObject({ version: "1.1.0", state: "current" });
  expect(await b.rest()).toMatchObject({ version: "1.0.0", state: "waiting", next: "1.1.0" });
  await queue();
  expect((await b.job())!.agents).toEqual([{ id: "claude", version: "1.0.0" }]);
  expect(await b.rest()).toMatchObject({ version: "1.0.0" });
  await queue();
  expect((await a.job())!.agents).toEqual([{ id: "claude", version: "1.1.0", unproven: true }]);
  await a.beat();
  expect(await b.rest()).toMatchObject({ version: "1.1.0", state: "current" });
  expect(await c.rest()).toMatchObject({ version: "1.1.0", state: "current" });
  // One earlier version stays.
  expect((await b.beat()).toSorted()).toEqual(["1.0.0", "1.1.0"]);
});

test("without any job the others follow after an hour", async () => {
  await release("1.0.0");
  const [a, b] = [await join("a"), await join("b")];
  await sql`update machine set agents = jsonb_set(agents, '{claude,since}', to_jsonb((now() - interval '2 hours')::text)) where organization_id = ${org.organizationId}`;
  await release("1.1.0");
  await a.rest();
  expect(await b.rest()).toMatchObject({ version: "1.0.0" });
  await sql`update machine set agents = jsonb_set(agents, '{claude,since}', to_jsonb((now() - interval '2 hours')::text)) where organization_id = ${org.organizationId}`;
  expect(await b.rest()).toMatchObject({ version: "1.1.0" });
});

test("a version that does not install stops at the first machine and is told once", async () => {
  await release("1.0.0");
  const [a, b] = [await join("a"), await join("b")];
  a.says["1.1.0"] = { state: "failed", error: "It does not start." };
  await release("1.1.0");
  expect(await a.rest()).toMatchObject({ version: "1.0.0", state: "failed", next: "1.1.0" });
  expect(await b.rest()).toMatchObject({ version: "1.0.0", state: "current" });
  expect(await b.beat()).toEqual(["1.0.0"]);
  expect((await view()).stopped).toMatchObject({ version: "1.1.0", machine: "a" });
  expect(await outages(hub, org.owner, [])).toContainEqual(
    expect.objectContaining({ kind: "agent-version", id: "claude" }),
  );
  // The vendor's next one is tried again.
  await release("1.2.0");
  expect(await a.rest()).toMatchObject({ version: "1.2.0", state: "current" });
  expect((await view()).stopped).toBeNull();
});

test("a machine that cannot download does not hold up the others, and blames no version", async () => {
  await release("1.0.0");
  const [a, b] = [await join("a"), await join("b")];
  a.says["1.1.0"] = { state: "failed", error: "No route.", unreached: true };
  await release("1.1.0");
  expect(await a.rest()).toMatchObject({ version: "1.0.0", state: "failed", error: "No route." });
  expect(await b.rest()).toMatchObject({ version: "1.1.0" });
  expect((await view()).stopped).toBeNull();
});

test("an agent that never begins with a new version goes on with the one before, at no cost to the job", async () => {
  await release("1.0.0");
  const [a, b] = [await join("a"), await join("b")];
  await queue();
  await a.job();
  await a.beat();
  await release("1.1.0");
  await a.rest();
  const { job: next } = await queue();
  expect((await a.job("neverBegan"))!.job.id).toBe(next.id);
  const [waiting] = await hub.db.select().from(job).where(eq(job.id, next.id));
  expect(waiting).toMatchObject({ state: "queued", recoveries: 0, notBefore: null });
  // Before any heartbeat: the next claim knows it already.
  expect(await a.job()).toMatchObject({
    job: { id: next.id },
    agents: [{ id: "claude", version: "1.0.0" }],
  });
  expect(await a.rest()).toMatchObject({ version: "1.0.0", state: "failed", next: "1.1.0" });
  expect(await b.rest()).toMatchObject({ version: "1.0.0" });
});

test("a job that begins with no version stops none", async () => {
  await release("1.0.0");
  const a = await join("a");
  await queue();
  await a.job();
  await a.beat();
  await release("1.1.0");
  await a.rest();
  const { job: next } = await queue();
  await a.job("neverBegan");
  expect((await view()).stopped).not.toBeNull();
  await a.job("neverBegan");
  const [failed] = await hub.db.select().from(job).where(eq(job.id, next.id));
  expect(failed!.state).toBe("failed");
  expect((await view()).stopped).toBeNull();
});

test("going back is instant everywhere, and holds until somebody takes the newer one", async () => {
  await release("1.0.0");
  const [a, b] = [await join("a"), await join("b")];
  await release("1.1.0");
  await changeAgent(hub, org.owner, "claude", { step: "update" });
  await a.rest();
  await b.rest();
  expect(await view()).toMatchObject({ version: "1.1.0", back: "1.0.0" });

  await changeAgent(hub, org.owner, "claude", { step: "back" });
  await queue();
  expect((await a.job())!.agents).toEqual([{ id: "claude", version: "1.0.0" }]);
  expect(await view()).toMatchObject({
    mode: "held",
    version: "1.0.0",
    back: null,
    machines: { a: { version: "1.0.0" }, b: { version: "1.0.0", state: "current" } },
  });
  await release("1.2.0");
  expect(await a.rest()).toMatchObject({ version: "1.0.0", state: "current" });

  await changeAgent(hub, org.owner, "claude", { step: "update" });
  expect(await a.rest()).toMatchObject({ version: "1.2.0" });
  expect(await b.rest()).toMatchObject({ version: "1.2.0" });
  expect((await view()).mode).toBe("automatic");
});

test("a fixed version stays, and one the registry does not have is refused", async () => {
  await release("1.0.0");
  await release("1.1.0");
  await release("1.2.0");
  const a = await join("a");
  await expect(
    changeAgent(hub, org.owner, "claude", { step: "fix", version: "9.9.9" }),
  ).rejects.toMatchObject({ kind: "not_found" });
  await changeAgent(hub, org.owner, "claude", { step: "fix", version: "1.1.0" });
  expect(await a.rest()).toMatchObject({ version: "1.1.0", state: "current" });
  await changeAgent(hub, org.owner, "claude", { step: "automatic" });
  expect(await a.rest()).toMatchObject({ version: "1.2.0" });
});

test("an agent that is off is gone from every machine, and its jobs say so", async () => {
  await release("1.0.0");
  const a = await join("a");
  await changeAgent(hub, org.owner, "claude", { step: "off" });
  await queue();
  expect(await a.job()).toBeNull();
  expect(await a.beat()).toEqual([]);
  const [waiting] = (await listJobs(hub, org.owner, {})).jobs;
  expect(waiting!.wait!.text).toContain("turned off");
  await changeAgent(hub, org.owner, "claude", { step: "automatic" });
  expect(await a.rest()).toMatchObject({ version: "1.0.0" });
  expect(await a.job()).not.toBeNull();
});

test("an agent of the machine's own image runs as it is", async () => {
  await release("1.0.0");
  const { node } = await addNode(hub, org.owner, org.poolId, {}, "own");
  await queue();
  expect((await claim(hub, node))!.agents).toEqual([]);
  expect((await view()).machines.own).toEqual({ id: "claude", version: "1", state: "image" });
});

test("a new machine starts with what the others use while one of them tries the next", async () => {
  await release("1.0.0");
  const a = await join("a");
  await join("b");
  await release("1.1.0");
  await a.rest();
  expect(await (await join("c")).rest()).toMatchObject({ version: "1.0.0", state: "waiting" });
});

test("only who runs the machines changes a version", async () => {
  const other = await addOrganization(hub);
  await release("1.0.0");
  await changeAgent(hub, org.owner, "claude", { step: "fix", version: "1.0.0" });
  const theirs = await readFleet(hub, other.owner);
  expect(theirs.agents.every((a) => a.mode === "automatic")).toBe(true);
  const viewer = { ...org.owner, role: "viewer" as const };
  await expect(changeAgent(hub, viewer, "claude", { step: "off" })).rejects.toMatchObject({
    kind: "forbidden",
  });
});

test("a registry that is away is said, and what machines have goes on", async () => {
  await release("1.0.0");
  const a = await join("a");
  registry.answer(503);
  await release("1.0.0");
  expect(await view()).toMatchObject({ version: "1.0.0", problem: expect.stringContaining("503") });
  expect(await a.rest()).toMatchObject({ version: "1.0.0", state: "current" });
});

test("each organization's versions are looked up by the clock and on request", async () => {
  registry.publish("claude", "1.0.0");
  await lookForVersions(hub);
  expect(await row()).toMatchObject({ newest: "1.0.0" });
  expect((await row()).nextCheckAt.getTime()).toBeGreaterThan(Date.now() + 3_600_000);
  const before = registry.asked.length;
  await lookForVersions(hub);
  expect(registry.asked.length).toBe(before);
  await checkNow(hub, org.owner);
});
