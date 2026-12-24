import { summary } from "./attention.ts";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { budget, modelCall, project, usageTotal, usageRecord } from "../db/schema.ts";
import {
  addModel,
  addShop,
  apiOf,
  openAttempt,
  recordsOf,
  runJob,
  type Shop,
} from "../gateway/test/attempt.ts";
import { bodies, json, openProvider } from "../gateway/test/provider.ts";
import { gatewayTimes } from "../gateway/calls.ts";
import { addMember, openWorld } from "../test/world.ts";
import type { Person } from "./access.ts";
import { createBudget, renewHolds, reserve, updateBudget } from "./budgets.ts";
import { newId } from "./core.ts";
import { claim, finished, started } from "./leases.ts";
import { createProject } from "./projects.ts";
import { readJob } from "./views.ts";

const { hub, app } = await openWorld();
const provider = await openProvider(json(200, bodies["anthropic-messages"]));
afterAll(() => provider.close());
let shop: Shop;
beforeEach(async () => {
  shop = await addShop(hub);
  provider.seen.length = 0;
  provider.answer = json(200, bodies["anthropic-messages"]);
});
const ask = async (key: string, body: object = {}) => {
  const answer = await app.request("/gateway/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key },
    body: JSON.stringify({ model: "big", max_tokens: 1000, ...body }),
  });
  return { status: answer.status, headers: answer.headers, body: await answer.json() };
};
const limit = (over: object = {}) => ({
  projectId: null,
  period: "day" as const,
  limitMicroUsd: null,
  limitTokens: 5000,
  ...over,
});
const spend = (tokens: number, microUsd = 0, day = sql`(now() at time zone 'utc')::date`) =>
  hub.db.insert(usageTotal).values({
    organizationId: shop.organizationId,
    projectId: shop.project.id,
    day,
    agentId: shop.agentId,
    inputTokens: tokens,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    costMicroUsd: microUsd,
    calls: 1,
    unpriced: 0,
    estimated: 0,
  });

describe("a budget", () => {
  test("lets calls through until it is spent, and work starts again when it is raised", async () => {
    const id = await createBudget(hub, shop.owner, limit({ limitTokens: 2000 }));
    const at = await openAttempt(hub, shop, provider.url);
    // 1240 tokens each: the second passes the limit, the third finds it passed.
    expect([(await ask(at.key)).status, (await ask(at.key)).status]).toEqual([200, 200]);
    const refused = await ask(at.key);
    expect(refused).toMatchObject({ status: 402, body: { error: { type: "billing_error" } } });
    expect(refused.headers.get("x-should-retry")).toBe("false");
    expect(provider.seen).toHaveLength(2);
    const next = await runJob(hub, shop, at.agentId);
    expect(next.assignment).toBeNull();
    expect(await readJob(hub, shop.owner, next.job.id)).toMatchObject({
      state: "queued",
      reason: expect.any(String),
    });
    await updateBudget(hub, shop.owner, id, limit({ limitTokens: 9000 }));
    expect((await claim(hub, shop.node))?.job.id).toBe(next.job.id);
    expect((await ask(at.key)).status).toBe(200);
  });
  test("many calls at once pass it by no more than one", async () => {
    await createBudget(hub, shop.owner, limit({ limitTokens: 5000 }));
    const at = await openAttempt(hub, shop, provider.url);
    const wait = gatewayTimes.waitMs;
    gatewayTimes.waitMs = 15_000;
    try {
      const answers = await Promise.all(Array.from({ length: 12 }, () => ask(at.key)));
      const passed = answers.filter((a) => a.status === 200).length;
      // 5000 / 1240: four calls stay below, the fifth passes the limit.
      expect(passed).toBe(5);
      expect(new Set(answers.map((a) => a.status))).toEqual(new Set([200, 402]));
      expect(await recordsOf(hub, at.jobId)).toHaveLength(5);
      expect(await hub.db.select().from(modelCall)).toEqual([]);
    } finally {
      gatewayTimes.waitMs = wait;
    }
  });
  test("counts what calls in flight hold, across hubs, until they end or their hub dies", async () => {
    await createBudget(hub, shop.owner, limit());
    const call = (id: string) =>
      reserve(
        hub,
        { id, organizationId: shop.organizationId, projectId: shop.project.id },
        { tokens: 6000, microUsd: 0 },
      );
    const answers = await Promise.all(["a", "b", "c"].map(call));
    expect(answers.filter((a) => "held" in a)).toHaveLength(1);
    expect(answers.filter((a) => "wait" in a)).toHaveLength(2);
    const [held] = await hub.db.select().from(modelCall);
    await renewHolds(hub, [held!.id]);
    expect(await call("d")).toEqual({ wait: true });
    await hub.db.update(modelCall).set({ expiresAt: sql`now() - interval '1 second'` });
    expect(await call("e")).toEqual({ held: true });
    await hub.db.delete(modelCall);
  });
  test("tells a call that waited too long to come back", async () => {
    await createBudget(hub, shop.owner, limit({ limitTokens: 50_000 }));
    const at = await openAttempt(hub, shop, provider.url);
    const scope = { organizationId: shop.organizationId, projectId: shop.project.id };
    await reserve(hub, { id: "other", ...scope }, { tokens: 60_000, microUsd: 0 });
    const wait = gatewayTimes.waitMs;
    gatewayTimes.waitMs = 100;
    try {
      const answer = await ask(at.key);
      expect([answer.status, answer.headers.get("retry-after")]).toEqual([429, "30"]);
    } finally {
      gatewayTimes.waitMs = wait;
      await hub.db.delete(modelCall);
    }
  });
  test("of a project holds for that project only, and the organization's for all", async () => {
    const other = await createProject(hub, shop.owner, {
      name: "Ledger",
      key: "LED",
      repository: {
        connectionId: null,
        fullName: "acme/ledger",
        cloneUrl: "https://git.example.test/l.git",
      },
      defaultAgentId: null,
    });
    const { agentId } = await addModel(hub, shop, provider.url);
    await createBudget(hub, shop.owner, limit({ projectId: shop.project.id }));
    await spend(5000);
    expect((await runJob(hub, shop, agentId)).assignment).toBeNull();
    expect((await runJob(hub, shop, agentId, shop.owner, other.id)).assignment).not.toBeNull();
    await createBudget(hub, shop.owner, limit());
    expect((await runJob(hub, shop, agentId, shop.owner, other.id)).assignment).toBeNull();
    const neighbor = await addShop(hub);
    const theirs = await addModel(hub, neighbor, provider.url);
    expect((await runJob(hub, neighbor, theirs.agentId)).assignment).not.toBeNull();
  });
  test("starts again with its day or month", async () => {
    const { agentId } = await addModel(hub, shop, provider.url);
    await spend(
      9000,
      0,
      sql`(date_trunc('month', now() at time zone 'utc') - interval '1 day')::date`,
    );
    await createBudget(hub, shop.owner, limit());
    await createBudget(hub, shop.owner, limit({ period: "month" }));
    expect((await runJob(hub, shop, agentId)).assignment).not.toBeNull();
  });
});

describe("a cost budget", () => {
  const cost = limit({ limitMicroUsd: 1_000_000, limitTokens: null });
  test("an unpriced call holds its upper bound after retention without inventing a price", async () => {
    const at = await openAttempt(hub, shop, provider.url);
    const organizationId = shop.organizationId;
    await hub.db.insert(budget).values({ id: newId("bud"), organizationId, ...cost });
    const id = newId("call");
    await hub.db.insert(usageRecord).values({
      id,
      organizationId,
      projectId: shop.project.id,
      jobId: at.jobId,
      attemptId: at.assignment.attemptId,
      source: "gateway",
      inputTokens: 10,
      cachedInputTokens: 0,
      outputTokens: 20,
      unpricedMicroUsd: 1000000,
    });
    await hub.db.delete(usageRecord).where(eq(usageRecord.id, id));
    expect((await ask(at.key)).status).toBe(402);
    const api = apiOf(hub, shop.owner);
    expect((await api("GET", "/budgets")).body.budgets).toMatchObject([
      { spent: true, spentMicroUsd: 1000000, spentTokens: 30 },
    ]);
    expect((await api("GET", "/usage")).body.total).toMatchObject({
      calls: 1,
      unpriced: 1,
      costMicroUsd: null,
    });
  });
  test("is refused while an agent it covers has no price", async () => {
    await expect(createBudget(hub, shop.owner, cost)).rejects.toMatchObject({ kind: "invalid" });
    const { agentId } = await addModel(hub, shop, provider.url);
    await hub.db
      .update(project)
      .set({ defaultAgentId: agentId })
      .where(eq(project.id, shop.project.id));
    // Its project uses only the priced one.
    await createBudget(hub, shop.owner, { ...cost, projectId: shop.project.id });
  });
  test("stops work whose cost nobody knows, at the claim and in the gateway", async () => {
    const priced = await openAttempt(hub, shop, provider.url);
    const blind = await openAttempt(hub, shop, provider.url, { agent: { model: "other" } });
    // Set past the check, as when a price is taken out of a running job's connection.
    await hub.db
      .insert(budget)
      .values({ id: newId("bud"), organizationId: shop.organizationId, ...cost });
    expect((await ask(blind.key, { model: "other" })).status).toBe(402);
    expect((await ask(priced.key, { service_tier: "priority" })).status).toBe(402);
    expect(provider.seen).toEqual([]);
    expect((await ask(priced.key)).status).toBe(200);
    await expect(runJob(hub, shop, shop.agentId)).rejects.toMatchObject({ kind: "invalid" });
    await expect(runJob(hub, shop, blind.agentId)).rejects.toMatchObject({ kind: "invalid" });
    expect((await runJob(hub, shop, priced.agentId)).assignment).not.toBeNull();
  });
});

test("budgets are managed by those who may, within their organization", async () => {
  const member = await addMember(hub, shop.organizationId, "member");
  const api = apiOf(hub, shop.owner);
  const { status, body } = await api("POST", "/budgets", limit({ projectId: shop.project.id }));
  expect(status).toBe(201);
  await spend(1200);
  expect((await api("GET", "/budgets")).body.budgets).toMatchObject([
    { id: body.id, spentTokens: 1200, spent: false, project: { name: "Payments" } },
  ]);
  expect((await apiOf(hub, member)("POST", "/budgets", limit())).status).toBe(403);
  expect((await apiOf(hub, member)("DELETE", `/budgets/${body.id}`)).status).toBe(403);
  expect((await apiOf(hub, member)("GET", "/budgets")).status).toBe(403);
  const stranger = apiOf(hub, (await addShop(hub)).owner);
  expect((await stranger("GET", "/budgets")).body).toEqual({ budgets: [] });
  expect((await stranger("PUT", `/budgets/${body.id}`, limit())).status).toBe(404);
  expect((await stranger("POST", "/budgets", limit({ projectId: shop.project.id }))).status).toBe(
    404,
  );
  expect((await api("POST", "/budgets", limit({ limitTokens: null }))).status).toBe(400);
  expect((await api("DELETE", `/budgets/${body.id}`)).status).toBe(200);
  expect((await api("GET", "/budgets")).body).toEqual({ budgets: [] });
});

describe("usage", () => {
  const groups = async (person: Person, query = "") =>
    (await apiOf(hub, person)("GET", `/usage${query}`)).body;
  test("is grouped for those who may read it, and is one's own for everyone else", async () => {
    const at = await openAttempt(hub, shop, provider.url);
    await ask(at.key);
    const small = await openAttempt(hub, shop, provider.url, { agent: { model: "small" } });
    expect((await ask(small.key, { model: "small" })).status).toBe(200);
    const member = await addMember(hub, shop.organizationId, "member", "Mika");
    const other = await runJob(hub, shop, at.agentId, member);
    await ask(other.assignment!.profile.gateway!.key);

    for (const since of [new Date(Date.now() - 60000).toISOString(), "2020-01-01T00:00:00.000Z"]) {
      expect(await summary(hub, shop.owner, { since })).toMatchObject({
        costMicroUsd: 4500,
        unpriced: 0,
      });
      expect(await summary(hub, member, { since, mine: true })).toMatchObject({
        costMicroUsd: 1500,
      });
    }
    expect((await groups(shop.owner)).total).toMatchObject({
      calls: 3,
      inputTokens: 3600,
      cachedInputTokens: 3000,
      outputTokens: 120,
      costMicroUsd: 4500,
      unpriced: 0,
    });
    expect((await groups(shop.owner, "?group=model")).groups).toMatchObject([
      { key: "big", calls: 2 },
      { key: "small", calls: 1 },
    ]);
    expect((await groups(shop.owner, "?group=person")).groups).toMatchObject([
      { label: "Olivia Owner", calls: 2 },
      { label: "Mika", calls: 1 },
    ]);
    expect((await groups(shop.owner, "?group=project")).groups).toMatchObject([
      { label: "Payments", calls: 3 },
    ]);
    expect((await groups(shop.owner, "?mine=true")).total.calls).toBe(2);
    expect((await groups(member, "?group=person")).groups).toMatchObject([
      { label: "Mika", calls: 1 },
    ]);
    expect((await groups((await addShop(hub)).owner)).groups).toEqual([]);
    expect((await apiOf(hub, shop.owner)("GET", "/usage?from=2020-01-01")).status).toBe(400);
  });
  test("a coding tool's own count is taken once, where no gateway counted", async () => {
    const { job, assignment } = await runJob(hub, shop, shop.agentId);
    const lease = { leaseToken: assignment!.leaseToken };
    await started(hub, shop.node, assignment!.attemptId, { ...lease, baseSha: "a".repeat(40) });
    const end = () =>
      finished(hub, shop.node, assignment!.attemptId, {
        ...lease,
        outcome: "completed",
        lastSeq: 0,
        pushed: null,
        summary: null,
        error: null,
        usage: { inputTokens: 500, cachedInputTokens: 100, outputTokens: 20 },
      } as unknown as Parameters<typeof finished>[3]);
    await Promise.all([end(), end()]);
    expect(await recordsOf(hub, job.id)).toMatchObject([
      { source: "codingTool", inputTokens: 500, outputTokens: 20, costMicroUsd: null },
    ]);
    const [day] = await hub.db
      .select()
      .from(usageTotal)
      .where(eq(usageTotal.organizationId, shop.organizationId));
    expect(day!.inputTokens + day!.outputTokens).toBe(520);
  });
  test("a token limited to projects reads only theirs", async () => {
    const at = await openAttempt(hub, shop, provider.url);
    await ask(at.key);
    const limited = (projectIds: string[] | null): Person => ({
      ...shop.owner,
      token: { id: "t", scopes: ["jobs:read"], projectIds },
    });
    expect((await groups(limited([]))).total.calls).toBe(0);
    expect((await groups(limited([shop.project.id]))).total.calls).toBe(1);
  });
});
