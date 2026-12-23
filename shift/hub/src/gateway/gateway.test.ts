import { codingTools, modelWires, type ModelWire } from "@lictory/shift-contracts";
import { and, eq, sql } from "drizzle-orm";
import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { attempt, gatewayKey, job, jobEvent, modelCall, modelConnection } from "../db/schema.ts";
import { recoverCalls } from "../domain/budgets.ts";
import { checkConnection } from "../domain/checks.ts";
import { cancelJob } from "../domain/jobs.ts";
import { finished } from "../domain/leases.ts";
import { recoverLost } from "../domain/recovery.ts";
import { setConnectionEnabled, updateConnection } from "../domain/models.ts";
import { openWorld } from "../test/world.ts";
import { closeGateway, gatewayTimes } from "./calls.ts";
import { google } from "./providers.ts";
import {
  addModel,
  addShop,
  listen,
  openAttempt,
  recordsOf,
  runJob,
  SECRET,
  until,
  type Shop,
} from "./test/attempt.ts";
import { bodies, events, json, openProvider, stream } from "./test/provider.ts";
import { upstreamTimes } from "./upstream.ts";

const { hub, app } = await openWorld();
const server = await listen(app);
const provider = await openProvider(json(200, {}));
afterAll(async () => {
  await server.close();
  await provider.close();
});
let shop: Shop;
beforeEach(async () => {
  shop = await addShop(hub);
  provider.seen.length = 0;
});

const paths: Record<ModelWire, string> = {
  "anthropic-messages": "/v1/messages",
  "openai-responses": "/v1/responses",
  "openai-chat": "/v1/chat/completions",
};
const call = (key: string, wire: ModelWire, body: object | string = {}, init: RequestInit = {}) =>
  fetch(`${server.url}/gateway${paths[wire]}`, {
    method: "POST",
    ...init,
    headers: {
      ...(wire === "anthropic-messages"
        ? { "x-api-key": key }
        : { authorization: `Bearer ${key}` }),
      "content-type": "application/json",
      ...init.headers,
    },
    body: typeof body === "string" ? body : JSON.stringify({ model: "big", stream: true, ...body }),
  });
const jobRow = async (id: string) => (await hub.db.select().from(job).where(eq(job.id, id)))[0]!;
/** A call the reader did not wait out is written down a moment later. */
const recorded = (jobId: string, n: number) =>
  until(
    () => recordsOf(hub, jobId),
    (rows) => rows.length === n,
  );
const openAt = (
  wire: ModelWire = "anthropic-messages",
  over: Parameters<typeof openAttempt>[3] = {},
) => openAttempt(hub, shop, provider.url, { wire, ...over });

describe.each(modelWires)("%s", (wire) => {
  // 200 fresh at $3, 1000 cached at $0.30 and 40 out at $15 a million.
  const spent = {
    model: "big",
    source: "gateway",
    inputTokens: 1200,
    cachedInputTokens: 1000,
    outputTokens: 40,
    costMicroUsd: 1500,
    estimated: false,
  };
  /** The answer up to its text, without what it used. */
  const broken = (text = "Hello") => {
    const all = events[wire](text);
    return all.slice(0, all.findIndex((e) => JSON.stringify(e).includes(text)) + 1);
  };
  test("passes a stream on unchanged, with the company's key, and counts it", async () => {
    provider.answer = stream(events[wire]());
    const at = await openAt(wire);
    const answer = await call(at.key, wire);
    expect(answer.status).toBe(200);
    const text = await answer.text();
    const direct = await (
      await fetch(`${provider.url}/direct`, { method: "POST", body: "{}" })
    ).text();
    expect(text).toBe(direct);
    const [asked] = provider.seen;
    expect(JSON.stringify(asked!.headers)).toContain(SECRET);
    expect(JSON.stringify(asked)).not.toContain(at.key);
    // The last byte arrives after the record is written.
    expect(await recordsOf(hub, at.jobId)).toMatchObject([spent]);
    expect(await jobRow(at.jobId)).toMatchObject({
      inputTokens: 1200,
      cachedInputTokens: 1000,
      outputTokens: 40,
      costMicroUsd: 1500,
    });
  });
  test("counts an answer that is not streamed", async () => {
    provider.answer = json(200, bodies[wire]);
    const at = await openAt(wire);
    const answer = await call(at.key, wire, { stream: false });
    expect(await answer.json()).toEqual(bodies[wire]);
    expect(await recordsOf(hub, at.jobId)).toMatchObject([spent]);
  });
  test("hands each event over as it comes", async () => {
    let release = () => {};
    provider.answer = async (_, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write('data: {"first":true}\n\n');
      await new Promise<void>((resolve) => (release = resolve));
      response.end("data: [DONE]\n\n");
    };
    const at = await openAt(wire);
    const reader = (await call(at.key, wire)).body!.getReader();
    // The provider says nothing more until this arrived.
    expect(Buffer.from((await reader.read()).value!).toString()).toContain("first");
    release();
    expect(Buffer.from((await reader.read()).value!).toString()).toContain("[DONE]");
    expect((await reader.read()).done).toBe(true);
  });
  test("ends the provider's work when the agent stops listening, and estimates what it used", async () => {
    provider.answer = stream(broken("a".repeat(400)), { end: "hang" });
    const at = await openAt(wire);
    const abort = new AbortController();
    const answer = await call(at.key, wire, {}, { signal: abort.signal });
    const reader = answer.body!.getReader();
    let text = "";
    while (!text.includes("aaaa")) text += Buffer.from((await reader.read()).value!).toString();
    abort.abort();
    await provider.seen[0]!.closed;
    const [record] = await recorded(at.jobId, 1);
    expect(record).toMatchObject({ estimated: true });
    expect(record!.outputTokens).toBeGreaterThanOrEqual(100);
    expect(record!.inputTokens).toBeGreaterThan(0);
  });
  test("a stream the provider breaks off is broken off here too, and counted", async () => {
    provider.answer = stream(broken(), { end: "cut" });
    const at = await openAt(wire);
    const answer = await call(at.key, wire);
    await expect(answer.text()).rejects.toThrow();
    expect(await recordsOf(hub, at.jobId)).toMatchObject([{ estimated: true }]);
  });
  test("the provider's own error goes through, and costs nothing", async () => {
    const said = {
      type: "error",
      error: { type: "overloaded_error", message: `Busy (${SECRET})` },
    };
    provider.answer = json(529, said, { "retry-after": "7", "set-cookie": "a=b" });
    const at = await openAt(wire);
    const answer = await call(at.key, wire);
    expect([answer.status, answer.headers.get("retry-after")]).toEqual([529, "7"]);
    expect(answer.headers.get("set-cookie")).toBeNull();
    const text = await answer.text();
    expect(text).toContain("overloaded_error");
    expect(text).not.toContain(SECRET);
    expect(await recordsOf(hub, at.jobId)).toEqual([]);
  });
  test("a stream dies with its attempt", async () => {
    provider.answer = stream(events[wire]().slice(0, 1), { end: "hang" });
    const at = await openAt(wire);
    const answer = await call(at.key, wire);
    const rest = answer.text();
    await cancelJob(hub, shop.owner, at.jobId);
    await expect(rest).rejects.toThrow();
    await provider.seen[0]!.closed;
    expect((await call(at.key, wire)).status).toBe(401);
    expect(await recorded(at.jobId, 1)).toMatchObject([{ estimated: true }]);
  });
});

describe("a key", () => {
  test("is known by its hash only, and lives as long as its attempt", async () => {
    provider.answer = json(200, bodies["anthropic-messages"]);
    const at = await openAt();
    const [stored] = await hub.db.select().from(gatewayKey);
    expect(JSON.stringify(stored)).not.toContain(at.key);
    expect((await call(at.key, "anthropic-messages")).status).toBe(200);
    await finished(hub, shop.node, at.lease.attemptId, {
      leaseToken: at.lease.leaseToken,
      outcome: "completed",
      lastSeq: 0,
      pushed: null,
      summary: null,
      error: null,
      usage: { inputTokens: 9, cachedInputTokens: 0, outputTokens: 9 },
    } as Parameters<typeof finished>[3]);
    expect((await call(at.key, "anthropic-messages")).status).toBe(401);
    // What the coding tool says it used is what the gateway already counted.
    expect((await recorded(at.jobId, 1)).map((r) => r.source)).toEqual(["gateway"]);
  });
  test("stops with the lease, also while the call waits for its first byte", async () => {
    const before = gatewayTimes.checkMs;
    gatewayTimes.checkMs = 50;
    try {
      provider.answer = () => {};
      const at = await openAt();
      const waiting = call(at.key, "anthropic-messages");
      await until(
        async () => provider.seen.length,
        (n) => n === 1,
      );
      await hub.db
        .update(attempt)
        .set({ leaseExpiresAt: sql`now() - interval '1 second'` })
        .where(eq(attempt.id, at.lease.attemptId));
      expect((await waiting).status).toBe(401);
      await provider.seen[0]!.closed;
      await recoverLost(hub);
      expect((await call(at.key, "anthropic-messages")).status).toBe(401);
    } finally {
      gatewayTimes.checkMs = before;
    }
  });
  test("ends when an administrator turns its connection off", async () => {
    provider.answer = stream(events["openai-chat"]().slice(0, 1), { end: "hang" });
    const at = await openAt("openai-chat");
    const rest = (await call(at.key, "openai-chat")).text();
    await setConnectionEnabled(hub, shop.owner, at.connectionId, false);
    await expect(rest).rejects.toThrow();
    expect((await call(at.key, "openai-chat")).status).toBe(401);
  });
  test("made up, or of another kind, opens nothing", async () => {
    const at = await openAt();
    for (const key of ["", "shiftmodel_nope", at.lease.leaseToken])
      expect((await call(key, "anthropic-messages")).status).toBe(401);
    expect((await fetch(`${server.url}/gateway/v1/models`)).status).toBe(401);
    expect(
      (await fetch(`${server.url}/api/v1/jobs`, { headers: { authorization: `Bearer ${at.key}` } }))
        .status,
    ).toBe(401);
    expect(provider.seen).toEqual([]);
  });
  test("reaches only the models of its agent, however the request names them", async () => {
    provider.answer = json(200, bodies["openai-chat"]);
    const at = await openAt("openai-chat");
    const listed = await fetch(`${server.url}/gateway/v1/models`, {
      headers: { authorization: `Bearer ${at.key}` },
    });
    expect(((await listed.json()) as { data: { id: string }[] }).data.map((m) => m.id)).toEqual([
      "big",
    ]);
    expect((await call(at.key, "openai-chat", { model: "big", stream: false })).status).toBe(200);
    provider.seen.length = 0;
    const refused: (object | string)[] = [
      { model: "other" },
      { models: ["big", "other"] },
      { fallbacks: [{ model: "other" }] },
      { tools: [{ type: "advisor_20260301", model: "other" }] },
      '{"model":"big","model":"other"}',
      '{"model":"big","\\u006dodel":"other"}',
      '{"model":"big","Model":"other"}',
      '{"model":"big"} {"model":"other"}',
      '[{"model":"big"}]',
      "",
      "{",
    ];
    for (const body of refused)
      expect((await call(at.key, "openai-chat", body)).status, JSON.stringify(body)).toBeOneOf([
        400, 404,
      ]);
    expect((await call(at.key, "anthropic-messages")).status).toBe(404);
    expect(provider.seen).toEqual([]);
  });
});

describe("requests", () => {
  test("a caller's own keys and headers stay out, the protocol's go through", async () => {
    provider.answer = json(200, bodies["anthropic-messages"]);
    const at = await openAt();
    await call(
      at.key,
      "anthropic-messages",
      { stream: false },
      {
        headers: {
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "new-thing",
          cookie: "session=1",
          "x-forwarded-for": "10.0.0.1",
          "anthropic-workspace-id": "wrkspc_other",
        },
      },
    );
    const { headers } = provider.seen[0]!;
    expect(headers).toMatchObject({
      "x-api-key": SECRET,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "new-thing",
    });
    for (const name of ["cookie", "x-forwarded-for", "authorization", "anthropic-workspace-id"])
      expect(headers).not.toHaveProperty(name);
  });
  test("counting tokens is not a call that costs", async () => {
    provider.answer = json(200, { input_tokens: 12 });
    const at = await openAt();
    const answer = await fetch(`${server.url}/gateway/v1/messages/count_tokens`, {
      method: "POST",
      headers: { "x-api-key": at.key },
      body: JSON.stringify({ model: "big", messages: [] }),
    });
    expect(await answer.json()).toEqual({ input_tokens: 12 });
    expect(provider.seen[0]!.path).toBe("/v1/messages/count_tokens");
    expect(await recordsOf(hub, at.jobId)).toEqual([]);
  });
  test("asks a chat stream for its usage, and does without where a server refuses that", async () => {
    provider.answer = (seen, response) =>
      "stream_options" in seen.body
        ? json(400, { error: { message: "Unknown field: stream_options" } })(seen, response)
        : stream(events["openai-chat"]().toSpliced(2, 1))(seen, response);
    const at = await openAt("openai-chat");
    for (let i = 0; i < 2; i++) expect((await call(at.key, "openai-chat")).status).toBe(200);
    expect(provider.seen.map((s) => "stream_options" in s.body)).toEqual([true, false, false]);
    expect((await recorded(at.jobId, 2)).map((r) => r.estimated)).toEqual([true, true]);
  });
  test("a slow reader slows the provider down instead of filling the hub", async () => {
    let written = 0;
    provider.answer = async (seen, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      const block = `data: ${"x".repeat(64 * 1024)}\n\n`;
      for (let i = 0; i < 2000 && !response.destroyed; i++) {
        written += block.length;
        if (!response.write(block))
          await Promise.race([
            new Promise((resolve) => response.once("drain", resolve)),
            seen.closed,
          ]);
      }
      response.end();
    };
    const at = await openAt("openai-chat");
    const abort = new AbortController();
    const answer = await call(at.key, "openai-chat", {}, { signal: abort.signal });
    await answer.body!.getReader().read();
    await new Promise((resolve) => setTimeout(resolve, 700));
    // Of 128 MB only what the sockets between them hold.
    expect(written).toBeLessThan(24 * 1024 * 1024);
    abort.abort();
    await provider.seen[0]!.closed;
  });
  test("a provider that is gone, silent or redirecting is an error the agent can read", async () => {
    const at = await openAt();
    provider.answer = json(302, "", { location: "http://169.254.169.254/" });
    expect((await call(at.key, "anthropic-messages")).status).toBe(502);
    provider.answer = json(401, { error: { message: `Bad key ${SECRET.slice(0, 12)}` } });
    const refused = await call(at.key, "anthropic-messages");
    expect(refused.status).toBe(401);
    expect(await refused.text()).not.toContain(SECRET.slice(0, 12));
    const before = upstreamTimes.silenceMs;
    upstreamTimes.silenceMs = 100;
    try {
      provider.answer = () => {};
      expect((await call(at.key, "anthropic-messages")).status).toBe(502);
    } finally {
      upstreamTimes.silenceMs = before;
    }
    expect(await recordsOf(hub, at.jobId)).toHaveLength(1);
    await hub.db
      .update(modelConnection)
      .set({ baseUrl: "http://127.0.0.1:1" })
      .where(eq(modelConnection.id, at.connectionId));
    const gone = await call(at.key, "anthropic-messages");
    expect(gone.status).toBe(502);
    expect(await gone.json()).toMatchObject({ type: "error", error: { type: "api_error" } });
    // Nothing left the hub, so nothing was used.
    expect(await recordsOf(hub, at.jobId)).toHaveLength(1);
  });
  test("an unknown price makes the cost unknown, never zero", async () => {
    provider.answer = json(200, bodies["anthropic-messages"]);
    const at = await openAt("anthropic-messages", { agent: { model: "other" } });
    await call(at.key, "anthropic-messages", { model: "other", stream: false });
    const [cost] = await recorded(at.jobId, 1);
    expect(cost).toMatchObject({ model: "other", costMicroUsd: null });
    expect((await jobRow(at.jobId)).costMicroUsd).toBeNull();
  });
  test("a reply that finishes in the grace period reaches the client and the meter", async () => {
    provider.answer = stream(events["anthropic-messages"](), { everyMs: 25 });
    const at = await openAt();
    const rest = (await call(at.key, "anthropic-messages")).text();
    await closeGateway(hub, 2000);
    expect(await rest).toContain("Hello");
    expect(await recordsOf(hub, at.jobId)).toMatchObject([{ estimated: false, outputTokens: 40 }]);
  });

  test("a vanished hub leaves an estimate even without a budget, once across workers and late settlement", async () => {
    provider.answer = stream([], { end: "hang" });
    const at = await openAt();
    const rest = (await call(at.key, "anthropic-messages")).text().catch(() => "cut");
    await hub.db.update(modelCall).set({ expiresAt: sql`now()-interval '1 second'` });
    await Promise.all([recoverCalls(hub), recoverCalls(hub)]);
    const [record] = await recordsOf(hub, at.jobId);
    expect(record).toMatchObject({ estimated: true, model: "big", outputTokens: 0 });
    expect(record!.inputTokens).toBeGreaterThan(0);
    await closeGateway(hub);
    await rest;
    expect(await recordsOf(hub, at.jobId)).toHaveLength(1);
    expect((await jobRow(at.jobId)).inputTokens).toBe(record!.inputTokens);
  });

  test("a stopping hub writes down the calls it cuts off", async () => {
    provider.answer = stream(events["anthropic-messages"]().slice(0, 2), { end: "hang" });
    const at = await openAt();
    const rest = (await call(at.key, "anthropic-messages")).text().catch(() => "cut");
    await until(
      async () => provider.seen.length,
      (n) => n === 1,
    );
    await closeGateway(hub);
    expect(await recordsOf(hub, at.jobId)).toMatchObject([{ estimated: true }]);
    expect(await rest).toBe("cut");
    expect(await hub.db.select().from(modelCall)).toEqual([]);
  });
});

describe("providers", () => {
  test("Vertex gets a Google token, asked for once, never the key itself", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const secret = JSON.stringify({
      client_email: "shift@example.iam.gserviceaccount.com",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
      token_uri: "https://attacker.example",
    });
    const before = google.tokenUrl;
    google.tokenUrl = `${provider.url}/token`;
    try {
      provider.answer = (seen, response) =>
        (seen.path === "/token"
          ? json(200, { access_token: "ya29.token", expires_in: 3600 })
          : json(200, bodies["openai-chat"]))(seen, response);
      const at = await openAt("openai-chat", {
        connection: { provider: "vertex", secret, baseUrl: `${provider.url}/v1/endpoints/openapi` },
      });
      await Promise.all([1, 2].map(() => call(at.key, "openai-chat", { stream: false })));
      expect(provider.seen.map((s) => s.path).toSorted()).toEqual([
        "/token",
        "/v1/endpoints/openapi/chat/completions",
        "/v1/endpoints/openapi/chat/completions",
      ]);
      const asked = provider.seen.filter((s) => s.path !== "/token");
      expect(asked.map((s) => s.headers.authorization)).toEqual(Array(2).fill("Bearer ya29.token"));
      provider.answer = json(403, { error: { message: "refused ya29.token" } });
      await checkConnection(hub, shop.owner, at.connectionId);
      const [row] = await hub.db
        .select()
        .from(modelConnection)
        .where(eq(modelConnection.id, at.connectionId));
      expect(row!.problem).toContain("refused");
      expect(row!.problem).not.toContain("ya29.token");
    } finally {
      google.tokenUrl = before;
    }
  });
  test.each([
    ["azure", "openai-responses", "/openai/v1/responses", "api-key"],
    ["azure", "anthropic-messages", "/anthropic/v1/messages", "x-api-key"],
    ["bedrock", "anthropic-messages", "/anthropic/v1/messages", "x-api-key"],
    ["bedrock", "openai-chat", "/v1/chat/completions", "authorization"],
    ["openrouter", "openai-chat", "/api/v1/chat/completions", "authorization"],
    ["openrouter", "anthropic-messages", "/api/v1/messages", "authorization"],
  ] as const)("%s takes %s at %s", async (name, wire, path, header) => {
    provider.answer = json(200, bodies[wire]);
    const at = await openAt(wire, {
      connection: {
        provider: name,
        baseUrl: name === "openrouter" ? `${provider.url}/api/v1` : provider.url,
      },
    });
    expect((await call(at.key, wire, { stream: false })).status).toBe(200);
    expect(provider.seen[0]!.path).toBe(path);
    expect(provider.seen[0]!.headers[header]).toContain(SECRET);
  });
  test("an agent's own sign-in reaches the node as its one variable, and no gateway key exists", async () => {
    const { agentId } = await addModel(hub, shop, provider.url, {
      wire: "openai-responses",
      connection: {
        provider: "coding-tool-login",
        codingTool: "codex",
        baseUrl: null,
        wires: [],
        models: [],
      },
      agent: { model: null },
    });
    const { assignment } = await runJob(hub, shop, agentId);
    expect(assignment!.profile).toMatchObject({
      gateway: null,
      environment: { [codingTools.codex.signIn.variable]: SECRET },
    });
  });
  test("a changed key serves the next call of a running attempt", async () => {
    provider.answer = json(200, bodies["anthropic-messages"]);
    const at = await openAt();
    const [row] = await hub.db
      .select()
      .from(modelConnection)
      .where(eq(modelConnection.id, at.connectionId));
    await updateConnection(hub, shop.owner, at.connectionId, {
      name: row!.name,
      provider: row!.provider,
      credentialKind: row!.credentialKind,
      wires: row!.wires,
      baseUrl: row!.baseUrl,
      models: row!.models,
      secret: "sk-rotated",
    });
    await call(at.key, "anthropic-messages", { stream: false });
    expect(provider.seen[0]!.headers["x-api-key"]).toBe("sk-rotated");
  });
});

test("meters compressed replies even when the provider ignores identity", async () => {
  const { gzipSync } = await import("node:zlib");
  const wire = "openai-chat";
  const at = await openAt(wire);
  provider.answer = (_, response) =>
    response
      .writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" })
      .end(
        gzipSync(
          events[wire]()
            .map((e) => "data: " + JSON.stringify(e) + "\n\n")
            .join(""),
        ),
      );
  expect(await (await call(at.key, wire)).text()).toContain("Hello");
  expect(await recordsOf(hub, at.jobId)).toMatchObject([
    { estimated: false, inputTokens: 1200, outputTokens: 40 },
  ]);
});

test("redacts credentials from response headers and JSON error strings", async () => {
  const at = await openAt();
  provider.answer = json(
    400,
    JSON.stringify({ error: { message: SECRET } }).replace("sk-", "\\u0073k-"),
    { "x-request-id": SECRET },
  );
  const result = await call(at.key, "anthropic-messages");
  expect(JSON.stringify([Object.fromEntries(result.headers), await result.json()])).not.toContain(
    SECRET,
  );
});

test("a request sent on a reused connection is never repeated on a lost response", async () => {
  const local = await openProvider(json(200, bodies["anthropic-messages"]));
  try {
    const at = await openAttempt(hub, shop, local.url);
    await (await call(at.key, "anthropic-messages")).text();
    local.answer = (_, response) => response.destroy();
    expect((await call(at.key, "anthropic-messages")).status).toBe(502);
    expect(local.seen).toHaveLength(2);
    expect(await recordsOf(hub, at.jobId)).toHaveLength(2);
  } finally {
    await local.close();
  }
});

test("a Lictory attempt needs a live upstream lease for gateway access", async () => {
  const at = await openAt();
  await hub.db.update(job).set({ authority: "lictory" }).where(eq(job.id, at.jobId));
  provider.answer = json(200, bodies["anthropic-messages"]);
  expect((await call(at.key, "anthropic-messages")).status).toBe(401);
  expect(provider.seen).toHaveLength(0);
});

test("an attempt that expires during upload cannot start a call", async () => {
  const at = await openAt();
  provider.answer = json(200, bodies["anthropic-messages"]);
  const { callsOf } = await import("./calls.ts");
  let send!: () => void;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from('{"model":'));
      send = () => {
        controller.enqueue(Buffer.from('"big"}'));
        controller.close();
      };
    },
  });
  const result = fetch(server.url + "/gateway/v1/messages", {
    method: "POST",
    headers: { "x-api-key": at.key },
    body,
    duplex: "half",
  } as RequestInit);
  await until(
    async () => callsOf(hub).count(at.lease.attemptId),
    (n) => n === 1,
  );
  await hub.db
    .update(attempt)
    .set({ leaseExpiresAt: sql`clock_timestamp()-interval '1 second'` })
    .where(eq(attempt.id, at.lease.attemptId));
  send();
  expect((await result).status).toBe(401);
  expect(provider.seen).toHaveLength(0);
});

test("final usage is durable when the client sees the terminal event, even before EOF", async () => {
  const at = await openAt("openai-responses");
  provider.answer = stream(events["openai-responses"](), { end: "hang" });
  const reader = (await call(at.key, "openai-responses")).body!.getReader();
  try {
    let text = "";
    while (!text.includes("response.completed"))
      text += Buffer.from((await reader.read()).value!).toString();
    expect(await recordsOf(hub, at.jobId)).toMatchObject([{ estimated: false, inputTokens: 1200 }]);
  } finally {
    await reader.cancel();
  }
});

test("a streamed error cannot echo the provider credential across chunks", async () => {
  const at = await openAt();
  provider.answer = async (_, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write('data: {"type":"error","error":{"message":"' + SECRET.slice(0, 12));
    await new Promise((resolve) => setTimeout(resolve, 30));
    response.end(SECRET.slice(12) + '"}}\n\n');
  };
  const result = await call(at.key, "anthropic-messages");
  expect(await result.text()).not.toContain(SECRET);
});

test("a requested premium tier without a reported tier has unknown cost", async () => {
  const at = await openAt("openai-chat");
  provider.answer = json(200, bodies["openai-chat"]);
  await (await call(at.key, "openai-chat", { stream: false, service_tier: "priority" })).text();
  expect((await recordsOf(hub, at.jobId))[0]?.costMicroUsd).toBeNull();
});

test("a budget wait cannot carry a request beyond its lease", async () => {
  const at = await openAt();
  const { createBudget, reserve, releaseHold } = await import("../domain/budgets.ts");
  await createBudget(hub, shop.owner, {
    projectId: null,
    period: "day",
    limitTokens: 10,
    limitMicroUsd: null,
  });
  await reserve(
    hub,
    { id: at.jobId, organizationId: shop.organizationId, projectId: shop.project.id },
    { tokens: 100, microUsd: 0 },
  );
  provider.answer = json(200, bodies["anthropic-messages"]);
  const waiting = call(at.key, "anthropic-messages");
  const { callsOf } = await import("./calls.ts");
  await until(
    async () => callsOf(hub).count(at.lease.attemptId),
    (n) => n === 1,
  );
  await new Promise((resolve) => setTimeout(resolve, 150));
  await hub.db
    .update(attempt)
    .set({ leaseExpiresAt: sql`clock_timestamp()-interval '1 second'` })
    .where(eq(attempt.id, at.lease.attemptId));
  await releaseHold(hub.db, at.jobId);
  expect((await waiting).status).toBe(401);
  expect(provider.seen).toHaveLength(0);
});

test("a job whose hosts are limited cannot have its provider go further, and its log says so once", async () => {
  provider.answer = json(200, bodies["anthropic-messages"]);
  const search = { stream: false, tools: [{ type: "web_search_20250305", name: "web_search" }] };
  const free = await openAt();
  expect(free.assignment.profile.gateway!.hostsLimited).toBe(false);
  expect((await call(free.key, "anthropic-messages", search)).status).toBe(200);
  provider.seen.length = 0;

  await hub.db.execute(
    sql`update project set policy = jsonb_set(policy, '{allowedHosts}', '["registries"]')
      where id = ${shop.project.id}`,
  );
  const held = await openAt();
  expect(held.assignment.profile.gateway!.hostsLimited).toBe(true);
  for (let i = 0; i < 2; i++) {
    const answer = await call(held.key, "anthropic-messages", search);
    expect(answer.status).toBe(400);
    expect(await answer.json()).toMatchObject({ error: { type: "invalid_request_error" } });
  }
  expect((await call(held.key, "anthropic-messages", { stream: false })).status).toBe(200);
  expect(provider.seen).toHaveLength(1);
  const said = await hub.db
    .select({ data: jobEvent.data })
    .from(jobEvent)
    .where(and(eq(jobEvent.jobId, held.jobId), eq(jobEvent.type, "error")));
  expect(said).toEqual([{ data: { message: expect.stringContaining("web_search_20250305") } }]);
});
test("a machine that limits hosts limits the model's requests too", async () => {
  await hub.db.execute(
    sql`update machine set machine = machine || '{"hostsLimited": true}' where id = ${shop.node.id}`,
  );
  const at = await openAt();
  const keys = await hub.db
    .select({ limited: gatewayKey.hostsLimited })
    .from(gatewayKey)
    .where(eq(gatewayKey.attemptId, at.lease.attemptId));
  expect(keys).toEqual([{ limited: true }]);
});
