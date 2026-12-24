import type { ModelConnectionInput, SignInReport } from "@lictory/shift-contracts";
import type { MachineReport } from "@lictory/shift-contracts/node-protocol";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";
import { auditEntry, job, machineSignIn } from "../db/schema.ts";
import { addShop, apiOf, runJob, type Shop } from "../gateway/test/attempt.ts";
import { current } from "../notify/events.ts";
import type { Channel } from "../notify/channels.ts";
import { addMember, addNode, openWorld } from "../test/world.ts";
import type { Person } from "./access.ts";
import { attention } from "./attention.ts";
import { setNode } from "./fleet.ts";
import { startJob } from "./jobs.ts";
import {
  appendEvents,
  claim,
  finished,
  heartbeat,
  released,
  started,
  type NodeRow,
} from "./leases.ts";
import { listPlans, openTerminal, signOut } from "./machine-sign-ins.ts";
import { createAgent, createConnection, removeConnection } from "./models.ts";
import { readJob } from "./views.ts";

const { hub } = await openWorld();
let shop: Shop;
let second: NodeRow;
beforeEach(async () => {
  shop = await addShop(hub);
  second = (
    await addNode(
      hub,
      shop.owner,
      shop.poolId,
      { slots: 100, harnesses: shop.node.machine.harnesses } as Partial<MachineReport>,
      "node-2",
    )
  ).node;
});

let serials = 0;
const signedIn = (connectionId: string, over: Partial<SignInReport> = {}): SignInReport => ({
  connectionId,
  serial: `s${++serials}`,
  state: "signed_in",
  account: "ada@example.test",
  until: null,
  problem: null,
  checkedAt: new Date().toISOString(),
  ...over,
});
const beat = (by: NodeRow, signIns: SignInReport[], attempts: object[] = []) =>
  heartbeat(hub, by, {
    machine: by.machine,
    attempts: attempts as never,
    lastError: null,
    signIns,
  });
let names = 0;
async function plan(by: Person = shop.owner, over: Partial<ModelConnectionInput> = {}) {
  const codingTool = over.codingTool ?? "claude";
  const connectionId = await createConnection(hub, by, {
    name: `Plan ${++names}`,
    provider: "plan",
    credentialKind: "person",
    codingTool,
    ...over,
  });
  const agentId = await createAgent(hub, by, {
    name: `Agent ${names}`,
    codingTool,
    connectionId,
  });
  return { connectionId, agentId };
}
const start = (agentId: string, by: Person = shop.owner) =>
  startJob(hub, by, { projectId: shop.project.id, title: "x", task: "x", agentId }).then(
    (r) => r.job,
  );
const waitOf = async (id: string) => (await readJob(hub, shop.owner, id)).wait;
type Given = NonNullable<Awaited<ReturnType<typeof claim>>>;
const begin = (by: NodeRow, given: Given) =>
  started(hub, by, given.attemptId, { leaseToken: given.leaseToken, baseSha: "a".repeat(40) });
const finish = (by: NodeRow, given: Given) =>
  finished(hub, by, given.attemptId, {
    leaseToken: given.leaseToken,
    lastSeq: 0,
    outcome: "completed",
    pushed: null,
    usage: null,
    summary: null,
    error: null,
  });

describe("jobs", () => {
  test("a job goes only to a machine that is signed in, and says what it waits for", async () => {
    const { connectionId, agentId } = await plan();
    const row = await start(agentId);
    expect(await claim(hub, shop.node)).toBeNull();
    expect(await waitOf(row.id)).toMatchObject({ on: "sign_in", connectionId });

    const report = signedIn(connectionId);
    await beat(second, [report]);
    expect(await waitOf(row.id)).toMatchObject({ on: "slot" });
    expect(await claim(hub, shop.node)).toBeNull();
    const given = (await claim(hub, second))!;
    expect(given.profile).toMatchObject({
      gateway: null,
      environment: {},
      signIn: { connectionId, serial: report.serial },
    });
  });
  test.each<[string, Partial<SignInReport>]>([
    ["is still being checked", { state: "checking" }],
    ["ended", { state: "ended" }],
    ["ran out", { until: new Date(Date.now() - 1000).toISOString() }],
  ])("no job gets a sign-in that %s", async (_, over) => {
    const { connectionId, agentId } = await plan();
    const row = await start(agentId);
    await beat(shop.node, [signedIn(connectionId, over)]);
    expect(await claim(hub, shop.node)).toBeNull();
    expect(await waitOf(row.id)).toMatchObject({ on: "sign_in", connectionId });
  });
  test("a job says why a sign-in cannot be checked", async () => {
    const { connectionId, agentId } = await plan();
    const row = await start(agentId);
    const problem = "This machine cannot ask.";
    await beat(shop.node, [signedIn(connectionId, { state: "checking", problem })]);
    expect((await waitOf(row.id))!.text).toBe(problem);
  });
  test("a sign-in serves one job at a time on each machine", async () => {
    const { connectionId, agentId } = await plan();
    await beat(shop.node, [signedIn(connectionId)]);
    const rows = [await start(agentId), await start(agentId)];
    const first = (await claim(hub, shop.node))!;
    expect(await claim(hub, shop.node)).toBeNull();
    const other = rows.find((r) => r.id !== first.job.id)!;
    expect(await waitOf(other.id)).toMatchObject({ on: "slot", connectionId });
    // Another machine has a login of its own.
    await beat(second, [signedIn(connectionId)]);
    const beside = (await claim(hub, second))!;
    expect(beside.job.id).toBe(other.id);

    await start(agentId);
    expect(await claim(hub, shop.node)).toBeNull();
    await begin(shop.node, first);
    await finish(shop.node, first);
    expect(await claim(hub, shop.node)).not.toBeNull();
  });
  test("two machines that ask at once never share one", async () => {
    const { connectionId, agentId } = await plan();
    await beat(shop.node, [signedIn(connectionId)]);
    for (let i = 0; i < 4; i++) await start(agentId);
    const given = await Promise.all([1, 2, 3, 4].map(() => claim(hub, shop.node)));
    expect(given.filter(Boolean)).toHaveLength(1);
  });
  test("a refused sign-in ends on its machine only, and the job goes on at another at once", async () => {
    const { connectionId, agentId } = await plan();
    const report = signedIn(connectionId);
    await beat(shop.node, [report]);
    const row = await start(agentId);
    const given = (await claim(hub, shop.node))!;
    await begin(shop.node, given);
    await beat(second, [signedIn(connectionId)]);
    await appendEvents(hub, shop.node, given.attemptId, {
      leaseToken: given.leaseToken,
      events: [
        {
          seq: 1,
          type: "error",
          at: new Date().toISOString(),
          data: { message: "Refused.", signInRefused: true },
        },
      ],
    });
    await released(hub, shop.node, given.attemptId, {
      leaseToken: given.leaseToken,
      lastSeq: 1,
      reason: "Refused.",
      cause: "hub",
    });
    // A report that was on its way does not bring it back.
    await beat(shop.node, [report]);
    expect((await listPlans(hub, shop.owner))[0]!.machines.map((m) => m.state)).toEqual([
      "ended",
      "signed_in",
    ]);
    expect(await claim(hub, shop.node)).toBeNull();
    expect((await claim(hub, second))!.job.id).toBe(row.id);
  });
  // "work" wakes one machine that waits, and that may be one without the sign-in.
  test("the machine that is signed in is told itself, then and when a job gives the login back", async () => {
    const { connectionId, agentId } = await plan();
    const woken = () => hub.bus.wait((n) => n.topic === "node" && n.id === shop.node.id, 3000);
    const signed = woken();
    await beat(shop.node, [signedIn(connectionId)]);
    expect(await signed).toBe(true);
    await start(agentId);
    const given = (await claim(hub, shop.node))!;
    await begin(shop.node, given);
    const free = woken();
    await finish(shop.node, given);
    expect(await free).toBe(true);
  });
  test("a helper without its own sign-in here is missing, and one plan of a tool serves a job", async () => {
    const [lead, helper, other] = [
      await plan(),
      await plan(shop.owner, { codingTool: "codex" }),
      await plan(),
    ];
    const agentId = await createAgent(hub, shop.owner, {
      name: "Lead",
      codingTool: "claude",
      connectionId: lead.connectionId,
      helpers: [helper.agentId, other.agentId],
    });
    await beat(shop.node, [signedIn(lead.connectionId), signedIn(other.connectionId)]);
    const { assignment } = await runJob(hub, shop, agentId);
    expect(assignment!.profile.helpers).toEqual([]);
    await beat(second, [signedIn(lead.connectionId), signedIn(helper.connectionId)]);
    await start(agentId);
    const given = (await claim(hub, second))!;
    expect(given.profile.helpers.map((h) => h.signIn?.connectionId)).toEqual([helper.connectionId]);
    // Both are taken now.
    await start(helper.agentId);
    expect(await claim(hub, second)).toBeNull();
  });
  test("work that only has to be published needs no sign-in", async () => {
    const { connectionId, agentId } = await plan();
    await beat(shop.node, [signedIn(connectionId)]);
    const row = await start(agentId);
    const given = (await claim(hub, shop.node))!;
    await begin(shop.node, given);
    await released(hub, shop.node, given.attemptId, {
      leaseToken: given.leaseToken,
      lastSeq: 0,
      reason: "The code host is away.",
      cause: "node",
      done: { summary: "Done" },
    });
    await beat(shop.node, []);
    const again = (await claim(hub, shop.node))!;
    expect(again).toMatchObject({ job: { id: row.id, publishOnly: true } });
    expect(again.profile.signIn).toBeUndefined();
  });
});

describe("who", () => {
  test("a plan is signed in to by its owner alone, and nobody else learns of it", async () => {
    const mika = await addMember(hub, shop.organizationId, "member", "Mika");
    const admin = await addMember(hub, shop.organizationId, "admin");
    const { connectionId } = await plan(mika);
    await beat(shop.node, [signedIn(connectionId)]);
    const stranger = (await addShop(hub)).owner;
    const token = { ...mika, token: { id: "t", scopes: [], projectIds: null } };
    await openTerminal(hub, mika, connectionId, shop.node.id);
    for (const by of [admin, shop.owner, stranger])
      await expect(openTerminal(hub, by, connectionId, shop.node.id)).rejects.toMatchObject({
        kind: "not_found",
      });
    expect((await listPlans(hub, mika))[0]).toMatchObject({
      yours: true,
      machines: [{ state: "signed_in", account: "ada@example.test" }, { state: "none" }],
    });
    // An administrator sees that it is there, and may end it.
    expect((await listPlans(hub, admin))[0]).toMatchObject({
      yours: false,
      machines: [{ state: "signed_in", account: null }],
    });
    for (const by of [stranger, token]) expect(await listPlans(hub, by)).toEqual([]);
    await expect(signOut(hub, stranger, connectionId)).rejects.toMatchObject({ kind: "not_found" });
  });
  test("a company's plan is signed in to by whoever manages connections", async () => {
    const admin = await addMember(hub, shop.organizationId, "admin");
    const member = await addMember(hub, shop.organizationId, "member");
    const { connectionId } = await plan(admin, { codingTool: "codex", credentialKind: "workload" });
    await openTerminal(hub, shop.owner, connectionId, shop.node.id);
    await expect(openTerminal(hub, member, connectionId, shop.node.id)).rejects.toMatchObject({
      kind: "not_found",
    });
    expect(await listPlans(hub, member)).toEqual([]);
  });
  test("a machine cannot sign another organization's plan in, or keep one that is gone", async () => {
    const other = await addShop(hub);
    const theirs = await plan();
    const report = signedIn(theirs.connectionId);
    expect(await beat(other.node, [report])).toMatchObject({ signedOut: [report.serial] });
    expect(
      await hub.db
        .select()
        .from(machineSignIn)
        .where(eq(machineSignIn.connectionId, theirs.connectionId)),
    ).toEqual([]);
  });
});

describe("the end", () => {
  test("signing out reaches one machine or all, and the machine forgets the login", async () => {
    const { connectionId, agentId } = await plan();
    const [a, b] = [signedIn(connectionId), signedIn(connectionId)];
    await beat(shop.node, [a]);
    await beat(second, [b]);
    await signOut(hub, shop.owner, connectionId, shop.node.id);
    const row = await start(agentId);
    expect(await claim(hub, shop.node)).toBeNull();
    expect(await beat(shop.node, [a])).toMatchObject({ signedOut: [a.serial] });
    expect(await beat(shop.node, [])).not.toHaveProperty("signedOut");
    expect(await beat(second, [b])).not.toHaveProperty("signedOut");
    // Signed in again meanwhile, it is another one.
    await signOut(hub, shop.owner, connectionId);
    const again = signedIn(connectionId);
    expect(await beat(second, [again])).not.toHaveProperty("signedOut");
    expect((await claim(hub, second))!.job.id).toBe(row.id);
  });
  test("a removed connection, a leaver and a removed machine leave no sign-in", async () => {
    const mika = await addMember(hub, shop.organizationId, "member", "Mika");
    const [first, own] = [await plan(), await plan(mika)];
    const reports = [signedIn(first.connectionId), signedIn(own.connectionId)];
    await beat(shop.node, reports);
    await apiOf(hub, shop.owner)("POST", `/agents/${first.agentId}/steps`, { step: "archive" });
    await removeConnection(hub, shop.owner, first.connectionId);
    await removeConnection(hub, shop.owner, own.connectionId);
    expect((await beat(shop.node, reports)).signedOut).toEqual(reports.map((r) => r.serial));
    const { connectionId } = await plan();
    await beat(second, [signedIn(connectionId)]);
    await setNode(hub, shop.owner, second.id, "remove");
    // Nor as whom somebody was signed in there.
    expect(
      await hub.db.select().from(machineSignIn).where(eq(machineSignIn.nodeId, second.id)),
    ).toEqual([]);
    expect((await listPlans(hub, shop.owner))[0]).toMatchObject({
      id: connectionId,
      machines: [{ id: shop.node.id }],
    });
  });
  test("whose it is hears of an end, and of one that is near", async () => {
    const mika = await addMember(hub, shop.organizationId, "member", "Mika");
    const { connectionId } = await plan(mika);
    const channel = (method: string) =>
      ({
        id: "n",
        method,
        projectId: null,
        since: new Date(0),
        preferences: { mine: true, kinds: ["connection"], zone: "UTC", quiet: null, report: null },
      }) as unknown as Channel;
    const alerts = async (p: Person, method = "push") =>
      (await current(hub, p, channel(method))).alerts;
    const lines = async (p: Person) =>
      (await attention(hub, p)).outages!.filter((o) => o.kind === "sign-in");
    await beat(shop.node, [signedIn(connectionId)]);
    expect([await alerts(mika), await lines(mika)]).toEqual([[], []]);
    const soon = new Date(Date.now() + 3 * 86_400_000).toISOString();
    for (const over of [{ until: soon }, { state: "ended" as const }]) {
      await beat(shop.node, [signedIn(connectionId, over)]);
      expect(await lines(mika)).toMatchObject([{ id: `${connectionId}:${shop.node.id}` }]);
      expect(await alerts(mika)).toMatchObject([
        { item: { link: expect.stringContaining(connectionId) } },
      ]);
      // It is nobody else's, and no team's channel tells of it.
      expect([await lines(shop.owner), await alerts(shop.owner)]).toEqual([[], []]);
      expect(await alerts(mika, "slack")).toEqual([]);
    }
  });
});

test("the audit log says who opened a terminal and never as whom they signed in", async () => {
  const { connectionId } = await plan();
  await openTerminal(hub, shop.owner, connectionId, shop.node.id);
  await beat(shop.node, [signedIn(connectionId)]);
  const entries = await hub.db
    .select()
    .from(auditEntry)
    .where(sql`${auditEntry.target}->>'id' = ${connectionId}`);
  expect(entries.map((e) => e.action)).toEqual(
    expect.arrayContaining(["model_connection.sign_in", "machine.signed_in"]),
  );
  expect(JSON.stringify(entries)).not.toContain("ada@example.test");
  expect(await hub.db.select().from(job).limit(1)).toBeDefined();
});
