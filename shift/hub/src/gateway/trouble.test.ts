import { eq } from "drizzle-orm";
import { afterAll, beforeEach, expect, test } from "vitest";
import { breaker, modelConnection, notification } from "../db/schema.ts";
import { createBudget } from "../domain/budgets.ts";
import { finished } from "../domain/leases.ts";
import { updateConnection } from "../domain/models.ts";
import { readJob } from "../domain/views.ts";
import { own } from "../domain/core.ts";
import { addChannel } from "../notify/channels.ts";
import { current } from "../notify/events.ts";
import { openWorld } from "../test/world.ts";
import { upstreamTimes } from "./upstream.ts";
import { closeGateway } from "./calls.ts";
import { addShop, listen, openAttempt, SECRET, type Shop } from "./test/attempt.ts";
import { bodies, events, json, openProvider, stream } from "./test/provider.ts";

const { hub, app } = await openWorld();
const server = await listen(app);
const provider = await openProvider(json(200, {}));
afterAll(async () => {
  await server.close();
  await provider.close();
  await closeGateway(hub);
});
let shop: Shop;
beforeEach(async () => {
  shop = await addShop(hub);
});
type At = Awaited<ReturnType<typeof openAttempt>>;
const call = async (at: At, stream = false) => {
  const answer = await fetch(`${server.url}/gateway/v1/messages`, {
    method: "POST",
    headers: { "x-api-key": at.key, "content-type": "application/json" },
    body: JSON.stringify({ model: "big", max_tokens: 100, stream }),
  });
  await answer.text().catch(() => {});
  return answer.status;
};
/** The agent gives up over it, as every coding tool does in the end. */
const giveUp = async (at: At) => {
  await finished(hub, shop.node, at.lease.attemptId, {
    leaseToken: at.lease.leaseToken,
    outcome: "failed",
    error: "API error",
    summary: null,
    pushed: null,
    lastSeq: 0,
    usage: null,
  });
  return readJob(hub, shop.owner, at.jobId);
};
const downUntil = async (at: At) =>
  (await hub.db.select().from(breaker).where(eq(breaker.key, at.connectionId)))[0]?.until ?? null;

test("a rate limit is waited for as long as the provider says", async () => {
  const at = await openAttempt(hub, shop, provider.url);
  provider.answer = json(429, {}, { "retry-after": "600" });
  expect(await call(at)).toBe(429);
  const job = await giveUp(at);
  expect(job).toMatchObject({ state: "queued", wait: { on: "rate_limit" } });
  const seconds = (Date.parse(job.wait!.until!) - Date.now()) / 1000;
  expect(seconds).toBeGreaterThan(580);
  expect(seconds).toBeLessThan(601);
});

test.each([
  ["an answer of 503", json(503, {}), false],
  [
    "a stream cut in the middle",
    stream(events["anthropic-messages"]().slice(0, 2), { end: "cut" }),
    true,
  ],
])(
  "%s is the provider's, and three in a row hold back the connection",
  async (_, answer, streams) => {
    const at = await openAttempt(hub, shop, provider.url);
    provider.answer = answer;
    await call(at, streams);
    await call(at, streams);
    expect(await downUntil(at)).toBeNull();
    await call(at, streams);
    expect(await downUntil(at)).not.toBeNull();
    expect(await giveUp(at)).toMatchObject({
      state: "queued",
      wait: { on: "provider", connectionId: at.connectionId },
    });
  },
);

test("a refused credential holds back the connection at once, and a new one lets it go on", async () => {
  const at = await openAttempt(hub, shop, provider.url);
  provider.answer = json(401, {});
  await call(at);
  expect(await downUntil(at)).not.toBeNull();
  expect(await giveUp(at)).toMatchObject({ state: "queued", wait: { on: "provider" } });
  const [row] = await hub.db
    .select()
    .from(modelConnection)
    .where(eq(modelConnection.id, at.connectionId));
  await updateConnection(hub, shop.owner, at.connectionId, {
    name: row!.name,
    provider: row!.provider,
    credentialKind: "workload",
    wires: row!.wires,
    baseUrl: row!.baseUrl,
    models: row!.models,
    secret: `${SECRET}-new`,
  });
  expect(await downUntil(at)).toBeNull();
});

test("a request the provider does not like is the agent's to fix", async () => {
  const at = await openAttempt(hub, shop, provider.url);
  provider.answer = json(400, { error: { message: "max_tokens is too large" } });
  for (let i = 0; i < 4; i++) await call(at);
  expect(await downUntil(at)).toBeNull();
  expect(await giveUp(at)).toMatchObject({ state: "failed", cause: "agent" });
});

test("a spent budget pauses its jobs until it has room, and the connection stays in use", async () => {
  await createBudget(hub, shop.owner, {
    projectId: null,
    period: "day",
    limitTokens: 1000,
    limitMicroUsd: null,
  });
  const at = await openAttempt(hub, shop, provider.url);
  provider.answer = json(200, bodies["anthropic-messages"]);
  expect(await call(at)).toBe(200);
  expect(await call(at)).toBe(402);
  const job = await giveUp(at);
  expect(job).toMatchObject({ state: "queued", wait: { on: "budget" } });
  expect(new Date(job.wait!.until!).getUTCHours()).toBe(0);
  expect(await downUntil(at)).toBeNull();
});

test.each([false, true])(
  "complete silence opens the breaker on the first call (stream %s)",
  async (started) => {
    const at = await openAttempt(hub, shop, provider.url);
    const old = upstreamTimes.silenceMs;
    try {
      upstreamTimes.silenceMs = 150;
      provider.answer = started
        ? stream(events["anthropic-messages"]().slice(0, 2), { end: "hang" })
        : () => {};
      await call(at, true);
      expect(await downUntil(at)).not.toBeNull();
      expect((await readJob(hub, shop.owner, at.jobId)).wait?.on).toBe("provider");
      const { id } = await addChannel(
        hub,
        shop.owner,
        {
          method: "webhook",
          url: "https://hook.test/alerts",
          secret: "synthetic-notification-signing-key",
          projectId: null,
        },
        { mine: false, kinds: ["connection"], quiet: null, report: null, zone: "UTC" },
      );
      const [channel] = await hub.db
        .select()
        .from(notification)
        .where(own(notification, shop.owner.organizationId, id));
      const { alerts } = await current(hub, shop.owner, channel!);
      expect(alerts.map((a) => a.kind)).toEqual(["connection"]);
      expect(await giveUp(at)).toMatchObject({ state: "queued", wait: { on: "provider" } });
    } finally {
      upstreamTimes.silenceMs = old;
    }
  },
);

test("a stream may take longer than the silence limit", async () => {
  const at = await openAttempt(hub, shop, provider.url);
  const old = upstreamTimes.silenceMs;
  try {
    upstreamTimes.silenceMs = 300;
    provider.answer = stream(events["anthropic-messages"](), { everyMs: 100 });
    expect(await call(at, true)).toBe(200);
    expect((await readJob(hub, shop.owner, at.jobId)).wait).toBeNull();
  } finally {
    upstreamTimes.silenceMs = old;
  }
});
