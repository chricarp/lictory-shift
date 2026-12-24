import type {
  ModelConnectionInput,
  ModelConnectionView,
  AgentView,
  TokenScope,
} from "@lictory/shift-contracts";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { member as memberRow } from "../db/auth-schema.ts";
import {
  apiToken,
  auditEntry,
  job,
  modelConnection,
  node,
  agent,
  project,
  schedule,
  secret,
} from "../db/schema.ts";
import {
  addModel,
  addShop,
  apiOf,
  openAttempt,
  price,
  runJob,
  SECRET,
  type Shop,
} from "../gateway/test/attempt.ts";
import { bodies, json, openProvider } from "../gateway/test/provider.ts";
import { addMember, openWorld } from "../test/world.ts";
import type { Person } from "./access.ts";
import { hash, newId } from "./core.ts";
import { cancelJob, messageJob, retryJob, startJob } from "./jobs.ts";
import { claim, heartbeat, released } from "./leases.ts";
import { createBudget } from "./budgets.ts";
import { createAgent, removeConnection } from "./models.ts";
import { readJob } from "./views.ts";

const { hub } = await openWorld();
/** A provider that lists two models and answers whoever has the key. */
const works: Parameters<typeof openProvider>[0] = (seen, response) =>
  (seen.headers["x-api-key"] !== SECRET
    ? json(401, { error: { message: `no ${String(seen.headers["x-api-key"])}` } })
    : seen.path.startsWith("/v1/models")
      ? json(200, { data: [{ id: "big", display_name: "Big" }, { id: "new" }] })
      : json(200, bodies["anthropic-messages"]))(seen, response);
const provider = await openProvider(works);
afterAll(() => provider.close());
let shop: Shop;
let admin: Person;
let member: Person;
beforeEach(async () => {
  shop = await addShop(hub);
  admin = await addMember(hub, shop.organizationId, "admin", "Ada");
  member = await addMember(hub, shop.organizationId, "member", "Mika");
  // Its agent had models once, so that connecting some neither repairs it nor makes another.
  const [gone] = await hub.db
    .insert(modelConnection)
    .values({
      id: newId("mc"),
      organizationId: shop.organizationId,
      name: "Gone",
      provider: "anthropic",
      credentialKind: "workload",
      models: [],
      wires: [],
      removedAt: new Date(),
    })
    .returning();
  await hub.db.update(agent).set({ connectionId: gone!.id }).where(eq(agent.id, shop.agentId));
  provider.seen.length = 0;
  provider.answer = works;
});
/** The same person through an API token of theirs. */
async function token(person: Person): Promise<Person> {
  const id = newId("tok");
  const scopes: TokenScope[] = ["jobs:read", "jobs:write"];
  await hub.db.insert(apiToken).values({
    id,
    organizationId: person.organizationId,
    name: "CI",
    hash: hash(id),
    userId: person.userId,
    scopes,
  });
  return { ...person, token: { id, scopes, projectIds: null } };
}
const company: ModelConnectionInput = {
  name: "Company",
  provider: "anthropic",
  baseUrl: provider.url,
  credentialKind: "workload",
  secret: SECRET,
  models: [{ id: "big", price }],
};
const mine: ModelConnectionInput = {
  ...company,
  name: "Mika's own",
  credentialKind: "person",
  provider: "plan",
  secret: undefined,
  baseUrl: null,
  codingTool: "claude",
  models: [],
};
const use = (connectionId: string | null, over: object = {}) => ({
  name: "Agent",
  codingTool: "claude",
  connectionId,
  model: "big",
  ...over,
});
const own = { model: null };

describe("connections", () => {
  test("a credential goes in and never comes out", async () => {
    const api = apiOf(hub, admin);
    const made = await api("POST", "/model-connections", company);
    expect(made).toMatchObject({
      status: 201,
      body: { settings: { hasSecret: true, wires: ["anthropic-messages"] }, agents: 0 },
    });
    const path = `/model-connections/${made.body.id}`;
    const { secret: _, ...rest } = company;
    const said = [
      made,
      await api("GET", "/model-connections"),
      await api("GET", path),
      await api("PUT", path, { ...rest, name: "Renamed" }),
      await hub.db.select().from(auditEntry),
      await hub.db.select().from(modelConnection),
      await hub.db.select().from(secret),
    ];
    expect(JSON.stringify(said)).not.toContain(SECRET);
    expect((await api("GET", path)).body).toMatchObject({
      name: "Renamed",
      settings: { hasSecret: true },
    });
  });
  test("only those who may manage connections see or change the company's", async () => {
    const { body } = await apiOf(hub, admin)("POST", "/model-connections", company);
    const stranger = (await addShop(hub)).owner;
    provider.seen.length = 0;
    for (const person of [member, await token(admin), stranger]) {
      const api = apiOf(hub, person);
      if (person !== stranger)
        expect((await api("POST", "/model-connections", { ...company, name: "More" })).status).toBe(
          403,
        );
      const listed = await api("GET", "/model-connections");
      if (person.token) expect(listed.status).toBe(403);
      else expect(listed.body).toEqual({ connections: [] });
      const path = `/model-connections/${body.id}`;
      for (const [method, at, data] of [
        ["GET", path],
        ["PUT", path, company],
        ["DELETE", path],
        ["POST", `${path}/test`],
        ["GET", `${path}/models`],
        ["POST", `${path}/steps`, { step: "disable" }],
      ] as const)
        expect((await api(method, at, data)).status, `${method} ${at}`).toBe(404);
    }
    expect(provider.seen).toEqual([]);
  });
  test("a stored key never follows a changed address", async () => {
    const api = apiOf(hub, admin);
    const { body } = await api("POST", "/model-connections", company);
    const { secret: _, ...rest } = company;
    const elsewhere = { ...rest, baseUrl: provider.url.replace("127.0.0.1", "localhost") };
    const path = `/model-connections/${body.id}`;
    expect((await api("PUT", path, elsewhere)).status).toBe(400);
    const beside = { ...rest, baseUrl: `${provider.url}/another-team` };
    expect((await api("PUT", path, beside)).status).toBe(400);
    expect((await api("PUT", path, { ...rest, baseUrl: `${provider.url}/` })).status).toBe(200);
    expect((await api("PUT", path, { ...elsewhere, secret: "sk-another" })).status).toBe(200);
    expect(
      await hub.db.select().from(secret).where(eq(secret.organizationId, shop.organizationId)),
    ).toHaveLength(1);
  });
  test.each<[string, Partial<ModelConnectionInput>]>([
    ["no key where one is needed", { secret: undefined }],
    ["a key with a line break", { secret: "sk-a\nb" }],
    [
      "a metadata address",
      { provider: "self-hosted", baseUrl: "http://169.254.169.254/v1", wires: ["openai-chat"] },
    ],
    [
      "the same written as a number",
      { provider: "self-hosted", baseUrl: "http://2852039166/", wires: ["openai-chat"] },
    ],
    [
      "the same inside IPv6",
      {
        provider: "self-hosted",
        baseUrl: "http://[::ffff:169.254.169.254]/",
        wires: ["openai-chat"],
      },
    ],
    ["a key in the address", { baseUrl: "https://user:pass@example.test" }],
    ["a key over plain http", { baseUrl: "http://example.test" }],
    ["a protocol the provider lacks", { wires: ["openai-chat"] }],
    ["no address where one is needed", { provider: "azure", baseUrl: null }],
    ["a Google token sent elsewhere", { provider: "vertex", baseUrl: "https://example.test" }],
    [
      "a personal plan shared",
      { provider: "plan", secret: undefined, baseUrl: null, codingTool: "claude" },
    ],
    [
      "a pasted login of a plan",
      { provider: "plan", credentialKind: "person", baseUrl: null, codingTool: "claude" },
    ],
    [
      "a Claude token",
      { provider: "tool-token", credentialKind: "person", baseUrl: null, codingTool: "claude" },
    ],
    ["a model twice", { models: [{ id: "a" }, { id: "a" }] }],
  ])("refuses %s", async (_, over) => {
    expect(
      (await apiOf(hub, admin)("POST", "/model-connections", { ...company, ...over })).status,
    ).toBe(400);
  });
  test("private addresses are an administrator's to use, not a person's", async () => {
    const internal = {
      ...company,
      provider: "self-hosted",
      wires: ["openai-chat"],
      baseUrl: `${provider.url}/v1`,
    };
    provider.answer = (seen, response) =>
      (seen.method === "GET" ? json(200, { data: [] }) : json(200, bodies["openai-chat"]))(
        seen,
        response,
      );
    expect((await apiOf(hub, admin)("POST", "/model-connections", internal)).status).toBe(201);
    provider.seen.length = 0;
    const personal = { ...internal, credentialKind: "person", name: "Own" };
    expect((await apiOf(hub, member)("POST", "/model-connections", personal)).status).toBe(400);
    // A name that leads there is refused when it is looked up.
    const named = { ...personal, baseUrl: `http://localhost:${new URL(provider.url).port}/v1` };
    expect((await apiOf(hub, member)("POST", "/model-connections", named)).status).toBe(400);
    expect(provider.seen).toEqual([]);
  });
  test("removal waits for the agents, then forgets the key and frees the name", async () => {
    const api = apiOf(hub, admin);
    const made = await api("POST", "/model-connections", company);
    const path = `/model-connections/${made.body.id}`;
    const agent = await api("POST", "/agents", use(made.body.id));
    expect((await api("DELETE", path)).status).toBe(409);
    await api("POST", `/agents/${agent.body.id}/steps`, { step: "archive" });
    expect((await api("DELETE", path)).status).toBe(200);
    expect(
      await hub.db.select().from(secret).where(eq(secret.organizationId, shop.organizationId)),
    ).toEqual([]);
    expect((await api("GET", path)).status).toBe(404);
    expect((await api("POST", `/agents/${agent.body.id}/steps`, { step: "restore" })).status).toBe(
      400,
    );
    expect((await api("POST", "/model-connections", company)).status).toBe(201);
    expect((await api("POST", "/model-connections", company)).status).toBe(409);
  });
  test("an agent and the removal of its connection never both succeed", async () => {
    for (let i = 0; i < 5; i++) {
      const { body } = await apiOf(hub, admin)("POST", "/model-connections", {
        ...company,
        name: `C${i}`,
      });
      await Promise.allSettled([
        createAgent(hub, admin, { ...use(body.id), codingTool: "claude", name: `P${i}` }),
        removeConnection(hub, admin, body.id),
      ]);
      const [row] = await hub.db
        .select()
        .from(modelConnection)
        .where(eq(modelConnection.id, body.id));
      const using = await hub.db.select().from(agent).where(eq(agent.connectionId, body.id));
      expect(using.length).toBe(row!.removedAt ? 0 : 1);
    }
  });
});

describe("a person's own connection", () => {
  const addOwn = async () => {
    const api = apiOf(hub, member);
    const connection = await api("POST", "/model-connections", mine);
    expect(connection.status).toBe(201);
    const agent = await api("POST", "/agents", use(connection.body.id, own));
    expect(agent.status).toBe(201);
    await heartbeat(hub, shop.node, {
      machine: shop.node.machine,
      attempts: [],
      lastError: null,
      signIns: [
        {
          connectionId: connection.body.id,
          serial: "one",
          state: "signed_in",
          account: null,
          until: null,
          problem: null,
          checkedAt: null,
        },
      ],
    });
    return { connectionId: connection.body.id as string, agentId: agent.body.id as string };
  };
  const startAs = (person: Person, agentId: string) =>
    startJob(hub, person, { projectId: shop.project.id, title: "Fix", task: "Fix it", agentId });

  test("is a name to administrators, who can only remove it, and nothing to colleagues", async () => {
    const { connectionId, agentId } = await addOwn();
    const seen = (await apiOf(hub, admin)("GET", "/model-connections")).body
      .connections as ModelConnectionView[];
    expect(seen).toMatchObject([
      { name: mine.name, owner: { name: "Mika" }, settings: null, steps: ["remove"] },
    ]);
    const path = `/model-connections/${connectionId}`;
    const as = apiOf(hub, admin);
    expect((await as("PUT", path, mine)).status).toBe(403);
    expect((await as("POST", `${path}/steps`, { step: "disable" })).status).toBe(403);
    expect((await as("PUT", `/agents/${agentId}`, use(null, own))).status).toBe(404);
    expect(
      (await as("POST", "/agents", use(connectionId, { ...own, name: "Borrowed" }))).status,
    ).toBe(404);
    const colleague = apiOf(hub, await addMember(hub, shop.organizationId, "member", "Noor"));
    expect((await colleague("GET", "/model-connections")).body).toEqual({ connections: [] });
    const visible = (await colleague("GET", "/agents")).body.agents as AgentView[];
    expect(visible.map((p) => p.id)).not.toContain(agentId);
    expect((await as("DELETE", path)).status).toBe(200);
    expect((await apiOf(hub, member)("GET", "/agents?archived=true")).body.agents).toContainEqual(
      expect.objectContaining({ id: agentId, archived: true }),
    );
  });
  test("needs its owner signed in, not a token or an administrator for them", async () => {
    expect((await apiOf(hub, await token(member))("POST", "/model-connections", mine)).status).toBe(
      403,
    );
    const { connectionId } = await addOwn();
    const api = apiOf(hub, await token(member));
    expect((await api("GET", "/model-connections")).status).toBe(403);
    expect((await api("DELETE", `/model-connections/${connectionId}`)).status).toBe(404);
  });
  test("runs what its owner starts, and nobody else's work", async () => {
    const { agentId, connectionId } = await addOwn();
    const { assignment } = await runJob(hub, shop, agentId, member);
    expect(assignment!.profile.signIn).toEqual({ connectionId, serial: "one" });
    for (const person of [admin, await token(member)])
      await expect(startAs(person, agentId)).rejects.toMatchObject({ kind: "invalid" });
  });
  test("a colleague cannot steer, retry or continue work that runs on it", async () => {
    const { agentId } = await addOwn();
    const { job: started, assignment } = await runJob(hub, shop, agentId, member);
    for (const by of [admin, await token(member)])
      await expect(messageJob(hub, by, started.id, "Do mine too")).rejects.toMatchObject({
        kind: "conflict",
      });
    await messageJob(hub, member, started.id, "And the tests");
    await cancelJob(hub, admin, started.id);
    // Cancellation leaves the machine time to save its work before a new claim.
    await released(hub, shop.node, assignment!.attemptId, {
      leaseToken: assignment!.leaseToken,
      lastSeq: 0,
      reason: "Stopped",
    });
    await retryJob(hub, admin, started.id);
    expect(await claim(hub, shop.node)).toBeNull();
    expect(await readJob(hub, member, started.id)).toMatchObject({ state: "held" });
    await hub.db.update(job).set({ state: "completed" }).where(eq(job.id, started.id));
    await messageJob(hub, admin, started.id, "Now this");
    expect(await claim(hub, shop.node)).toBeNull();
    // Back in its owner's hands it runs again.
    await hub.db.update(job).set({ state: "failed" }).where(eq(job.id, started.id));
    await retryJob(hub, member, started.id);
    expect((await claim(hub, shop.node))?.job.id).toBe(started.id);
  });
  test("ends with its owner's membership", async () => {
    const { agentId } = await addOwn();
    await startAs(member, agentId);
    await hub.db
      .delete(memberRow)
      .where(
        and(eq(memberRow.userId, member.userId), eq(memberRow.organizationId, shop.organizationId)),
      );
    expect(await claim(hub, shop.node)).toBeNull();
  });
});

describe("agents", () => {
  let connectionId: string;
  beforeEach(async () => {
    ({
      body: { id: connectionId },
    } = await apiOf(hub, admin)("POST", "/model-connections", company));
  });
  test.each<[string, object]>([
    ["a coding tool that speaks another protocol", { codingTool: "codex" }],
    ["a model the connection lacks", { model: "huge" }],
    ["no model", { model: null }],
    ["an unknown option", { options: { turbo: true } }],
    ["an option of the wrong kind", { options: { effort: true } }],
  ])("refuses %s", async (_, over) => {
    expect((await apiOf(hub, admin)("POST", "/agents", use(connectionId, over))).status).toBe(400);
  });
  test("take the only connection there is, and are not made without one", async () => {
    const add = async (codingTool: string, name: string) =>
      apiOf(hub, admin)("POST", "/agents", { name, codingTool });
    const { body } = await add("claude", "First");
    expect(body).toMatchObject({ connectionId, model: "big", problem: null });
    expect((await add("codex", "Second")).status).toBe(400);
    await apiOf(hub, admin)("POST", "/model-connections", { ...company, name: "Spare" });
    expect((await add("claude", "Third")).body.error.message).toContain("Spare");
    const nowhere = { ...use(null), name: "First" };
    expect((await apiOf(hub, admin)("PUT", `/agents/${body.id}`, nowhere)).status).toBe(400);
  });
  test("parts of another organization do not exist", async () => {
    const other = await addShop(hub);
    const foreign = await addModel(hub, other, provider.url);
    const api = apiOf(hub, admin);
    expect((await api("POST", "/agents", use(foreign.connectionId))).status).toBe(404);
    const path = `/agents/${foreign.agentId}`;
    expect((await api("GET", path)).status).toBe(404);
    expect((await api("PUT", path, use(connectionId))).status).toBe(404);
    expect((await api("POST", `${path}/steps`, { step: "archive" })).status).toBe(404);
  });
  test("say what they wait for, without a project nobody named", async () => {
    const api = apiOf(hub, admin);
    await api("POST", "/agents", use(connectionId));
    const wait = async () =>
      ((await api("GET", "/agents")).body.agents as AgentView[]).find((p) => p.name === "Agent")!
        .wait;
    expect(await wait()).toBeNull();
    await hub.db
      .update(node)
      .set({ machine: sql`${node.machine} || '{"harnesses":[]}'::jsonb` })
      .where(eq(node.organizationId, shop.organizationId));
    expect(await wait()).toMatchObject({
      on: "machine",
      text: expect.stringMatching(/^It needs a machine with/),
    });
  });
  test("are listed for whoever can start work, and changed by those who may", async () => {
    await apiOf(hub, admin)("POST", "/agents", use(connectionId));
    const listed = (await apiOf(hub, member)("GET", "/agents")).body.agents as AgentView[];
    expect(listed.find((p) => p.name === "Agent")).toMatchObject({
      connection: { name: company.name },
      problem: null,
      steps: [],
    });
    expect((await apiOf(hub, member)("POST", "/agents", use(connectionId))).status).toBe(404);
    expect(
      (await apiOf(hub, member)("POST", "/agents", use(null, { ...own, name: "Bare" }))).status,
    ).toBe(403);
    const viewer = await addMember(hub, shop.organizationId, "viewer");
    expect((await apiOf(hub, viewer)("GET", "/agents")).status).toBe(403);
  });
  test("stay while something starts work with them", async () => {
    const api = apiOf(hub, admin);
    const { body } = await api("POST", "/agents", use(connectionId));
    const step = (name: string) => api("POST", `/agents/${body.id}/steps`, { step: name });
    await hub.db
      .update(project)
      .set({ defaultAgentId: body.id })
      .where(eq(project.id, shop.project.id));
    expect((await step("archive")).status).toBe(409);
    await hub.db
      .update(project)
      .set({ defaultAgentId: null, policy: { ...shop.project.policy, reviewAgentId: body.id } })
      .where(eq(project.id, shop.project.id));
    expect((await step("archive")).status).toBe(409);
    await hub.db
      .update(project)
      .set({ policy: shop.project.policy })
      .where(eq(project.id, shop.project.id));
    await hub.db.insert(schedule).values({
      id: newId("sch"),
      organizationId: shop.organizationId,
      projectId: shop.project.id,
      title: "Nightly",
      task: "Update",
      agentId: body.id,
      cron: "0 3 * * *",
      timeZone: "UTC",
      enabled: true,
      nextRunAt: new Date(Date.now() + 1e6),
      ownerUserId: admin.userId,
    });
    expect((await step("archive")).status).toBe(409);
    await hub.db.update(schedule).set({ enabled: false });
    expect((await step("archive")).status).toBe(200);
    expect((await step("restore")).status).toBe(200);
  });
  test("say what keeps them from running", async () => {
    const api = apiOf(hub, admin);
    const { body } = await api("POST", "/agents", use(connectionId));
    const problem = async () =>
      ((await api("GET", `/agents/${body.id}`)).body as AgentView).problem;
    expect(await problem()).toBeNull();
    await api("POST", `/model-connections/${connectionId}/steps`, { step: "disable" });
    expect(await problem()).toContain(company.name);
    await api("POST", `/model-connections/${connectionId}/steps`, { step: "enable" });
    const [machine] = await hub.db.select().from(node).where(eq(node.id, shop.node.id));
    await hub.db
      .update(node)
      .set({ machine: { ...machine!.machine, harnesses: [] } })
      .where(eq(node.id, shop.node.id));
    expect(await problem()).toBeNull();
    expect(((await api("GET", `/agents/${body.id}`)).body as AgentView).wait?.on).toBe("machine");
  });
  test("a connection cannot lose a model its agents use, nor its price under a cost budget", async () => {
    const api = apiOf(hub, admin);
    const { body } = await api("POST", "/agents", use(connectionId));
    const path = `/model-connections/${connectionId}`;
    expect((await api("PUT", path, { ...company, models: [{ id: "small" }] })).status).toBe(409);
    // The agent every organization of these tests has uses the agent's own sign-in.
    await api("POST", `/agents/${shop.agentId}/steps`, { step: "archive" });
    await hub.db.update(project).set({ defaultAgentId: body.id });
    expect((await api("POST", `/agents/${shop.agentId}/steps`, { step: "archive" })).status).toBe(
      200,
    );
    await createBudget(hub, admin, {
      projectId: null,
      period: "month",
      limitMicroUsd: 1e9,
      limitTokens: null,
    });
    expect((await api("PUT", path, { ...company, models: [{ id: "big" }] })).status).toBe(400);
    expect((await api("PUT", path, company)).status).toBe(200);
  });
  test("a job keeps to the models its agent had when it was claimed", async () => {
    const at = await openAttempt(hub, shop, provider.url);
    const [row] = await hub.db.select().from(agent).where(eq(agent.id, at.agentId));
    expect(row).toMatchObject({ model: "big" });
    expect(at.assignment.profile.gateway).toMatchObject({
      baseUrl: "http://shift.test/gateway",
      wires: ["anthropic-messages"],
    });
  });
});
