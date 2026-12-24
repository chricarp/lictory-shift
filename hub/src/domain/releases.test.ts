import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundlePath } from "@lictory/shift-contracts/releases";
import { MAX_RECOVERIES } from "./recovery.ts";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, expect, test } from "vitest";
import { job } from "../db/schema.ts";
import { addNode, addOrganization, machine, openWorld } from "../test/world.ts";
import { createPool, nodeByCredential, setNode } from "./fleet.ts";
import { startJob } from "./jobs.ts";
import { claim, heartbeat, released } from "./leases.ts";

const folder = mkdtempSync(join(tmpdir(), "shift-install-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const next = { version: "0.0.0-new", image: "it's an image", sha256: "a".repeat(64) };
writeFileSync(join(folder, "release.json"), JSON.stringify(next));
writeFileSync(join(folder, "node.tar.gz"), "the bundle");
writeFileSync(join(folder, "install.sh"), 'HUB=@\nIMAGE=@\nOTHER=@\necho "$HUB $IMAGE"\n');
const { hub, app, sql } = await openWorld({ SHIFT_NODE_BUNDLE: folder });

let org: Awaited<ReturnType<typeof addOrganization>>;
beforeEach(async () => {
  org = await addOrganization(hub);
});
const old = { updates: true, version: "0.0.0-old" };
const joined = async (name: string, poolId = org.poolId, over: object = old) => {
  const { credential, node } = await addNode(hub, org.owner, poolId, over, name);
  return {
    id: node.id,
    node,
    async beat(says: object = {}) {
      const by = await nodeByCredential(hub, credential);
      const answer = await heartbeat(hub, by, {
        machine: { ...machine, ...over, ...says },
        attempts: [],
        lastError: null,
      });
      return answer.update?.version ?? null;
    },
  };
};

const dies = (id: string) =>
  sql`update machine set last_seen_at=now()-interval '10 minutes' where id=${id}`;

test("one idle machine proves a version, the other idle ones follow together, busy ones one by one", async () => {
  const [a, b, c, d, e] = await Promise.all(["a", "b", "c", "d", "e"].map((n) => joined(n)));
  for (const n of [a!, b!]) {
    await startJob(hub, org.owner, { projectId: org.project.id, title: n.id, task: "Run" });
    expect(await claim(hub, n.node)).not.toBeNull();
  }
  expect(await a!.beat()).toBeNull();
  expect(await c!.beat()).toBe(next.version);
  expect(await d!.beat()).toBeNull();
  await c!.beat({ version: next.version });
  expect(await Promise.all([d!.beat(), e!.beat()])).toEqual([next.version, next.version]);
  expect(await b!.beat()).toBeNull();
  await d!.beat({ version: next.version });
  await e!.beat({ version: next.version });
  expect(await a!.beat()).toBe(next.version);
  expect(await b!.beat()).toBeNull();
  // It died on the way. The version works elsewhere.
  await dies(a!.id);
  expect(await b!.beat()).toBe(next.version);
});

test("a machine that dies does not block the rest, a version that takes two with it goes no further", async () => {
  const [a, b, c] = await Promise.all(["a", "b", "c"].map((n) => joined(n)));
  for (const n of [a!, b!]) {
    expect(await n.beat()).toBe(next.version);
    await dies(n.id);
  }
  expect(await c!.beat()).toBeNull();
  await setNode(hub, org.owner, a!.id, "remove");
  expect(await c!.beat()).toBe(next.version);
});

test("a node that never got the offer is offered again", async () => {
  const node = await joined("a");
  expect(await node.beat()).toBe(next.version);
  expect(await node.beat()).toBe(next.version);
});

test("a version that failed on one node stops there, until that node is out of service", async () => {
  const [a, b] = [await joined("a"), await joined("b")];
  expect(await a.beat({ updateFailed: next.version })).toBeNull();
  expect(await b.beat()).toBeNull();
  await dies(a.id);
  expect(await b.beat()).toBeNull();
  await setNode(hub, org.owner, a.id, "quarantine");
  expect(await b.beat()).toBe(next.version);
});

test("other pools and organizations do not wait, and a node that may not update is left alone", async () => {
  const here = await joined("a");
  expect(await here.beat()).toBe(next.version);
  const pool = await createPool(hub, org.owner, { name: "Second", projectIds: null });
  expect(await (await joined("b", pool.id)).beat()).toBe(next.version);
  org = await addOrganization(hub);
  expect(await (await joined("c")).beat()).toBe(next.version);
  org = await addOrganization(hub);
  expect(await (await joined("d", org.poolId, { ...old, updates: false })).beat()).toBeNull();
  expect(await (await joined("e", org.poolId, { version: "0.0.0" })).beat()).toBeNull();
});

test("a job given back on purpose waits for nothing and never runs out of tries", async () => {
  const { credential } = await addNode(hub, org.owner, org.poolId);
  const by = await nodeByCredential(hub, credential);
  const made = await startJob(hub, org.owner, { projectId: org.project.id, title: "T", task: "T" });
  for (let i = 0; i < MAX_RECOVERIES + 2; i++) {
    const given = (await claim(hub, by))!;
    await released(hub, by, given.attemptId, {
      leaseToken: given.leaseToken,
      reason: "Update",
      lastSeq: 0,
      cause: "node",
    });
  }
  const [row] = await hub.db.select().from(job).where(eq(job.id, made.job.id));
  expect(row).toMatchObject({ state: "queued", recoveries: 0 });
});

test("the installer carries the hub's values as plain text, and only this version is served", async () => {
  const script = await (await app.request("/install.sh")).text();
  expect(execFileSync("sh", { input: script, encoding: "utf8" })).toBe(
    "http://shift.test it's an image\n",
  );
  expect(await (await app.request(bundlePath(next.version))).text()).toBe("the bundle");
  for (const path of [
    bundlePath("0.0.0-old"),
    "/install/..%2frelease.json",
    "/install/release.json",
  ])
    expect((await app.request(path)).status).toBe(404);
});
