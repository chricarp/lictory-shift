import type { ModelConnectionInput } from "@lictory/shift-contracts";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";
import { connection, modelConnection, profile, project } from "../db/schema.ts";
import {
  addModel,
  addShop,
  apiOf,
  openAttempt,
  SECRET,
  type Shop,
} from "../gateway/test/attempt.ts";
import { bodies, json, openProvider, type Seen } from "../gateway/test/provider.ts";
import { openWorld } from "../test/world.ts";
import { checkConnections, credentialRefused } from "./checks.ts";
import * as github from "../hosts/github.ts";
import {
  checkHost,
  finishManifest,
  listConnections,
  listRepositories,
  removeConnection,
  resumeManifest,
  saveConnection,
  startManifest,
} from "./connections.ts";
import { newSecret, type Hub } from "./core.ts";

const { hub } = await openWorld();
type Answer = Parameters<typeof openProvider>[0];
const listed = (...ids: string[]) => json(200, { data: ids.map((id) => ({ id })) });
/** A provider with these models that answers one protocol for whoever has the key. */
const serves =
  (ids: string[], path = "/v1/messages", body: unknown = bodies["anthropic-messages"]): Answer =>
  (seen, response) =>
    (!Object.values(seen.headers).some((v) => String(v).includes(SECRET))
      ? json(401, { error: { message: "invalid key" } })
      : seen.method === "GET"
        ? listed(...ids)
        : seen.path !== path
          ? json(404, { error: "no such page" })
          : seen.body.model
            ? json(200, body)
            : json(400, { error: { message: "model is required" } }))(seen, response);
const provider = await openProvider(serves([]));
afterAll(() => provider.close());
let shop: Shop;
let api: ReturnType<typeof apiOf>;
beforeEach(async () => {
  shop = await addShop(hub);
  api = apiOf(hub, shop.owner);
  // As a new organization is: no agent yet.
  await hub.db.update(project).set({ defaultProfileId: null });
  await hub.db.delete(profile).where(eq(profile.organizationId, shop.organizationId));
  provider.seen.length = 0;
});
const input: ModelConnectionInput = {
  name: "Anthropic",
  provider: "anthropic",
  baseUrl: provider.url,
  credentialKind: "workload",
  secret: SECRET,
};
const save = (over: Partial<ModelConnectionInput> = {}) =>
  api("POST", "/model-connections", { ...input, ...over });
const agents = async () =>
  hub.db.select().from(profile).where(eq(profile.organizationId, shop.organizationId));
const rowOf = async (id: string) =>
  (await hub.db.select().from(modelConnection).where(eq(modelConnection.id, id)))[0]!;
/** As if it was last asked an hour or a day ago. */
const age = (table: typeof modelConnection | typeof connection, id: string, hours: number) =>
  hub.db
    .update(table)
    .set({ checkedAt: new Date(Date.now() - hours * 3_600_000) })
    .where(eq(table.id, id));

describe("a key", () => {
  test("is all it takes for an agent on the best model", async () => {
    provider.answer = serves(["claude-haiku-5-5", "claude-opus-5-6", "claude-ancient-1"]);
    const { status, body } = await save();
    expect(status).toBe(201);
    expect(body).toMatchObject({ problem: null, checkedAt: expect.any(String), profiles: 1 });
    expect(body.settings.models.map((m: { id: string }) => m.id)).toEqual([
      "claude-opus-5-6",
      "claude-haiku-5-5",
    ]);
    expect(await agents()).toMatchObject([
      { harness: "claude", model: "claude-opus-5-6", runtimeMode: "full-access" },
    ]);
    // The project that was made before it has an agent now.
    const [waited] = await hub.db.select().from(project).where(eq(project.id, shop.project.id));
    expect(waited!.defaultProfileId).toBe((await agents())[0]!.id);
    // Asking again, or a second key, makes no second agent.
    await api("POST", `/model-connections/${body.id}/test`);
    await save({ name: "Spare" });
    expect(await agents()).toHaveLength(1);
  });
  test("that is refused is kept with what the provider said, and no agent is made", async () => {
    provider.answer = serves(["claude-opus-5-6"]);
    const { status, body } = await save({ secret: "sk-wrong" });
    expect(status).toBe(201);
    expect(body.problem).toBe("It refused the credential.");
    expect(await agents()).toEqual([]);
    const { secret: _, ...rest } = input;
    const again = await api("PUT", `/model-connections/${body.id}`, { ...rest, secret: SECRET });
    expect(again.body.problem).toBeNull();
    expect(await agents()).toHaveLength(1);
  });
  test("without credit is found out before the first job", async () => {
    provider.answer = (seen, response) =>
      (seen.method === "GET"
        ? listed("claude-opus-5-6")
        : json(400, { error: { message: "Your credit balance is too low" } }))(seen, response);
    expect((await save()).body.problem).toContain("credit balance is too low");
    expect(await agents()).toEqual([]);
  });
  test("refused in the middle of work shows at once", async () => {
    const at = await openAttempt(hub, shop, provider.url);
    await credentialRefused(hub, await rowOf(at.connectionId));
    expect(await rowOf(at.connectionId)).toMatchObject({ problem: "It refused the credential." });
  });
});

describe("a server of one's own", () => {
  const own = { provider: "self-hosted", name: "Ours", baseUrl: `${provider.url}/v1` } as const;
  test.each([
    ["/v1/chat/completions", "openai-chat"],
    ["/v1/responses", "openai-responses"],
    ["/v1/messages", "anthropic-messages"],
  ] as const)("that answers at %s speaks %s", async (path, wire) => {
    provider.answer = serves(["house-model"], path, bodies[wire]);
    const { body } = await save(own);
    expect(body).toMatchObject({
      problem: null,
      settings: { wires: [wire], models: [{ id: "house-model" }] },
    });
    expect(await agents()).toMatchObject([{ model: "house-model" }]);
  });
  test("on the hub's own machine is reached from inside its container", async () => {
    const inside: Hub = { ...hub, config: { ...hub.config, SHIFT_LOCALHOST: "127.0.0.1" } };
    provider.answer = serves(["house-model"], "/v1/chat/completions", bodies["openai-chat"]);
    const { body } = await apiOf(inside, shop.owner)("POST", "/model-connections", {
      ...input,
      ...own,
      baseUrl: own.baseUrl.replace("127.0.0.1", "localhost"),
    });
    expect(body).toMatchObject({ problem: null, settings: { baseUrl: own.baseUrl } });
  });
  test("where nothing listens says so and stays", async () => {
    const { body } = await save({ ...own, baseUrl: "http://127.0.0.1:1/v1" });
    expect(body.problem).toEqual(expect.any(String));
    expect(await rowOf(body.id)).toMatchObject({ problem: body.problem });
  });
});

describe("a code host", () => {
  const TOKEN = "glpat-synthetic";
  const lists =
    (...levels: number[]): Answer =>
    (seen, response) =>
      (String(Object.values(seen.headers)).includes(TOKEN)
        ? json(
            200,
            levels.map((access_level, i) => ({
              path_with_namespace: `acme/r${i}`,
              http_url_to_repo: `${provider.url}/acme/r${i}.git`,
              default_branch: "trunk",
              permissions: { project_access: { access_level }, group_access: null },
            })),
          )
        : json(401, {}))(seen, response);
  const connect = async (token: string) => {
    const { id } = await saveConnection(hub, shop.owner, {
      name: "GitLab",
      kind: "gitlab",
      config: { baseUrl: provider.url },
      secret: token,
      webhookSecret: null,
    });
    return checkHost(hub, shop.owner, id);
  };
  test("says at once whether it takes the token, and keeps it either way", async () => {
    provider.answer = lists(40);
    expect(await connect("glpat-wrong")).toMatchObject({ problem: expect.any(String) });
    const [kept] = await listConnections(hub, shop.owner);
    expect(kept).toMatchObject({ configured: true, problem: expect.any(String) });
    await removeConnection(hub, shop.owner, kept!.id);
    expect(await connect(TOKEN)).toMatchObject({ problem: null, checkedAt: expect.any(String) });
  });
  test("that shows no repository is not ready", async () => {
    provider.answer = lists();
    expect((await connect(TOKEN)).problem).toEqual(expect.any(String));
  });
  test("tells which repositories Shift may push to", async () => {
    provider.answer = lists(40, 20);
    const { id } = await connect(TOKEN);
    expect(await listRepositories(hub, shop.owner, id)).toMatchObject([
      { fullName: "acme/r0", defaultBranch: "trunk", canPush: true },
      { fullName: "acme/r1", canPush: false },
    ]);
  });
  test("whose token ended is found by the clock, and so is its return", async () => {
    provider.answer = lists(40);
    const { id } = await connect(TOKEN);
    const problem = async () => (await listConnections(hub, shop.owner))[0]!.problem;
    provider.answer = json(401, {});
    await age(connection, id, 7);
    await checkConnections(hub);
    expect(await problem()).toEqual(expect.any(String));
    provider.answer = lists(40);
    await age(connection, id, 1);
    await checkConnections(hub);
    expect(await problem()).toBeNull();
  });
  test("a GitHub app left half way can be finished, and one never made leaves nothing", async () => {
    const start = async (name: string) => {
      const { action } = await startManifest(hub, shop.owner, {
        name,
        baseUrl: "https://github.example.test",
      });
      return new URL(action).searchParams.get("state")!;
    };
    await start("Left");
    expect(await listConnections(hub, shop.owner)).toEqual([]);
    const state = await start("Made");
    const exchange = vi.spyOn(github, "exchangeManifest").mockResolvedValue({
      appId: "1",
      slug: "made",
      privateKey: newSecret("key"),
      webhookSecret: newSecret("hook"),
      installUrl: "https://github.example.test/apps/made/installations/new?state=",
    });
    await finishManifest(hub, shop.owner, state, { code: "ok" });
    exchange.mockRestore();
    const [made, ...rest] = await listConnections(hub, shop.owner);
    expect(rest).toEqual([]);
    expect(made).toMatchObject({ name: "Made", configured: false });
    const { url } = await resumeManifest(hub, shop.owner, made!.id);
    expect(url).toMatch(/^https:\/\/github\.example\.test\/apps\/made\/installations\/new\?state=/);
  });
});

describe("as time goes by", () => {
  test("a connection that worked is asked again, seldom and for free", async () => {
    provider.answer = serves(["claude-opus-5-6"]);
    const { body } = await save();
    provider.seen.length = 0;
    await age(modelConnection, body.id, 1);
    await checkConnections(hub);
    expect(provider.seen).toEqual([]);
    provider.answer = json(401, {});
    await age(modelConnection, body.id, 7);
    // Two workers, one question.
    await Promise.all([checkConnections(hub), checkConnections(hub)]);
    expect(provider.seen.map((s: Seen) => s.method)).toEqual(["GET"]);
    expect((await rowOf(body.id)).problem).toBe("It refused the credential.");
  });
  test("one that failed is asked soon, and works again by itself", async () => {
    provider.answer = json(503, {});
    const { body } = await save();
    expect(body.problem).toContain("503");
    provider.answer = serves(["claude-opus-5-6"]);
    await age(modelConnection, body.id, 1);
    await checkConnections(hub);
    expect(await rowOf(body.id)).toMatchObject({
      problem: null,
      models: [{ id: "claude-opus-5-6" }],
    });
  });
  test("an answer about a key that was replaced meanwhile is thrown away", async () => {
    provider.answer = serves(["claude-opus-5-6"]);
    const { body } = await save();
    const { secret: _, ...rest } = input;
    let replaced: Promise<unknown> | undefined;
    provider.answer = async (seen, response) => {
      if (!replaced) {
        provider.answer = serves(["claude-opus-5-6"]);
        replaced = hub.db
          .update(modelConnection)
          .set({ secretId: null })
          .where(eq(modelConnection.id, body.id));
        await replaced;
      }
      return json(401, {})(seen, response);
    };
    await age(modelConnection, body.id, 7);
    await checkConnections(hub);
    expect(rest.name).toBe("Anthropic");
    expect((await rowOf(body.id)).problem).toBeNull();
  });
  test("another organization's connection is none of one's business", async () => {
    const other = await addShop(hub);
    const { connectionId } = await addModel(hub, other, provider.url);
    provider.seen.length = 0;
    expect((await api("POST", `/model-connections/${connectionId}/test`)).status).toBe(404);
    expect(provider.seen).toEqual([]);
  });
});
