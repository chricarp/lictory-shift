import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { createToken } from "../auth/tokens.ts";
import { job, jobInput } from "../db/schema.ts";
import { newSecret } from "../domain/core.ts";
import { invite, acceptInvitation } from "../domain/organizations.ts";
import { addOrganization, openWorld } from "../test/world.ts";

const { app, hub } = await openWorld();
async function setup() {
  const org = await addOrganization(hub);
  const projectId = org.project.id;
  const { token } = await createToken(hub, org.owner, {
    service: false,
    scopes: ["jobs:write"],
    projectIds: null,
    name: "automation",
  });
  const request = (
    path: string,
    data?: object,
    key?: string,
    method = data ? "POST" : "GET",
    auth = token,
  ) =>
    app.request("/api/v1" + path, {
      method,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + auth,
        ...(key && { "idempotency-key": key }),
      },
      ...(data && { body: JSON.stringify(data) }),
    });
  return { ...org, projectId, request };
}
test("the public reference describes validated requests and the job result", async () => {
  const spec = (await (await app.request("/openapi.json")).json()) as {
    paths: Record<string, unknown>;
  };
  expect(spec.paths["/jobs"]).toMatchObject({
    post: {
      requestBody: {
        content: {
          "application/json": {
            schema: {
              required: expect.arrayContaining(["projectId", "title", "task"]),
              properties: {
                files: {
                  type: "array",
                  items: { required: expect.arrayContaining(["name", "content"]) },
                },
              },
            },
          },
        },
      },
    },
    get: { parameters: expect.arrayContaining([expect.objectContaining({ name: "before" })]) },
  });
  expect(spec.paths["/jobs/{id}"]).toMatchObject({
    get: {
      responses: {
        "2XX": {
          content: { "application/json": { schema: { properties: { steps: expect.anything() } } } },
        },
      },
    },
  });
  expect(spec.paths["/audit"]).toBeUndefined();
  expect(spec.paths["/jobs/{id}/follow-ups"]).toBeUndefined();
  expect(spec.paths["/triggers/{org}/{id}"]).toMatchObject({
    post: { security: [{ trigger: [] }], requestBody: { required: true } },
  });
  for (const route of [
    "/projects",
    "/schedules",
    "/tokens",
    "/requests/{id}/answer",
    "/projects/{id}/triggers",
    "/jobs/{id}/messages",
  ])
    expect(spec.paths[route]).toBeDefined();
  for (const path of Object.values(spec.paths))
    for (const method of Object.values(path as object))
      expect(method).toMatchObject({
        description: expect.any(String),
        responses: {
          "2XX": { content: { "application/json": { schema: expect.anything() } } },
          default: { content: expect.anything() },
        },
      });
  expect((await app.request("/api")).status).toBe(200);
});
test("project automation keys survive replacing a service token and stay separate from personal starts", async () => {
  const { projectId, owner, request } = await setup();
  const writer = async (name: string) =>
    (
      await createToken(hub, owner, {
        name,
        service: true,
        scopes: ["jobs:write"],
        projectIds: [projectId],
      })
    ).token;
  const first = await writer("CI"),
    next = await writer("replacement");
  const body = { projectId, title: "Build", task: "Check" };
  const start = (key: string, token?: string) => request("/jobs", body, key, "POST", token);
  const { id } = (await (await start("ci/42", first)).json()) as { id: string };
  expect(await (await start("ci/42", next)).json()).toMatchObject({ id });
  expect((await start("other/42", next)).status).toBe(201);
  expect((await start("ci/42")).status).toBe(201);
  const say = (token: string) =>
    request(`/jobs/${id}/messages`, { text: "Go" }, "m", "POST", token);
  expect([(await say(first)).status, (await say(next)).status]).toEqual([200, 200]);
  expect(await hub.db.select().from(jobInput).where(eq(jobInput.jobId, id))).toHaveLength(1);
});
test("every advertised step is accepted by the steps endpoint", async () => {
  const { projectId, request } = await setup();
  const start = async (title: string) =>
    (await (await request("/jobs", { projectId, title, task: title })).json()) as {
      id: string;
      steps: string[];
    };
  const job = await start("First");
  expect(job.steps).toContain("cancel");
  for (const step of job.steps) {
    const { id } = await start(step);
    expect((await request("/jobs/" + id + "/steps", { step })).status, step).toBe(200);
  }
});
test("start and steer keys bind the input, even across a lost response and a state change", async () => {
  const { projectId, request, organizationId } = await setup();
  const body = { title: "title", task: "task", projectId };
  expect(await (await request("/jobs", { ...body, callbackUrl: "none" })).text()).toContain(
    "callbackUrl",
  );
  expect((await request("/jobs", { ...body, task: "a\0b" })).status).toBe(400);
  expect((await request("/usage?days=7")).status).toBe(400);
  expect((await request("/jobs", body, "a".repeat(201))).status).toBe(400);
  const starts = await Promise.all([request("/jobs", body, "k"), request("/jobs", body, "k")]);
  expect(starts.map((s) => s.status).toSorted()).toEqual([200, 201]);
  expect((await request("/jobs", { ...body, task: "other" }, "k")).status).toBe(409);
  const { id } = (await starts[0]!.json()) as { id: string };
  expect(await (await request("/jobs/pay-1")).json()).toMatchObject({ id });
  const path = "/jobs/" + id;
  const message = { text: "fix it" };
  expect((await request(path + "/messages", message, "m")).status).toBe(200);
  expect((await request(path + "/messages", message, "m")).status).toBe(200);
  expect((await request(path + "/messages", { text: "other" }, "m")).status).toBe(409);
  expect(
    await hub.db
      .select()
      .from(jobInput)
      .where(and(eq(jobInput.organizationId, organizationId), eq(jobInput.jobId, id))),
  ).toHaveLength(1);
  expect((await (await setup()).request("/jobs/pay-1")).status).toBe(404);
});
async function signIn(owner: Awaited<ReturnType<typeof setup>>["owner"]) {
  const email = owner.organizationId + "@example.test",
    password = newSecret("test");
  const { link } = await invite(hub, owner, { email, role: "admin" });
  await acceptInvitation(hub, {
    email,
    name: "Admin",
    password,
    token: new URLSearchParams(new URL(link).hash.slice(1)).get("token")!,
  });
  const headers = { origin: hub.config.SHIFT_URL, "content-type": "application/json" };
  const login = await app.request("/api/auth/sign-in/email", {
    method: "POST",
    headers,
    body: JSON.stringify({ email, password }),
  });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  return { ...headers, cookie };
}
test("host automation stays saved but inactive on project write and read without a code host", async () => {
  const { projectId, owner, agentId, request } = await setup();
  const path = "/projects/" + projectId;
  const { key, name, repository } = (await (await request(path)).json()) as {
    key: string;
    name: string;
    repository: object;
  };
  const policy = {
    repairDefaultBranch: true,
    intake: { enabled: true, labels: ["ready"] },
    reviewAgentId: agentId,
  };
  const put = await app.request("/api/v1" + path, {
    method: "PUT",
    headers: await signIn(owner),
    body: JSON.stringify({ name, key, repository, policy, defaultAgentId: agentId }),
  });
  expect(put.status).toBe(200);
  for (const res of [put, await request(path)])
    expect(await res.json()).toMatchObject({
      policy,
      effectivePolicy: {
        intake: { enabled: false },
        reviewAgentId: null,
        repairDefaultBranch: false,
      },
      hostProblem: expect.any(String),
    });
});
test("a lost schedule response can be replayed without duplicating future runs", async () => {
  const { projectId, owner } = await setup();
  const headers = await signIn(owner);
  const post = (key: string, task = "Run") =>
    app.request("/api/v1/schedules", {
      method: "POST",
      headers: { ...headers, ...(key && { "Idempotency-Key": key }) },
      body: JSON.stringify({ projectId, title: "Night", task, cron: "0 2 * * *" }),
    });
  const [first, again] = await Promise.all([post("pair-1"), post("pair-1")]);
  expect([first.status, again.status].toSorted()).toEqual([200, 201]);
  const { id } = (await first.json()) as { id: string };
  expect(await again.json()).toMatchObject({ id });
  expect([(await post("")).status, (await post("")).status]).toEqual([201, 201]);
  expect((await post("pair-1", "Changed")).status).toBe(409);
  expect(await (await post("pair-2")).json()).not.toMatchObject({ id });
});
test("a trigger authenticates, deduplicates and never takes settings from the event", async () => {
  const { projectId, request, agentId, organizationId, owner } = await setup();
  const secret = newSecret("test");
  const path = "/projects/" + projectId + "/triggers";
  const config = { name: "ci", template: "Fix red CI", agentId };
  expect((await request(path, { ...config, secret }, undefined, "PUT")).status).toBe(403);
  const headers = await signIn(owner);
  const manage = (method: string, data?: object) =>
    app.request("/api/v1" + path + (method === "DELETE" ? "/ci" : ""), {
      method,
      headers,
      ...(data && { body: JSON.stringify(data) }),
    });
  const { address } = (await (await manage("PUT", { ...config, secret })).json()) as {
    address: string;
  };
  expect(await (await manage("GET")).text()).not.toContain(secret);
  const call = (value: string) => request(address.slice(7), { agentId: "bad" }, "1", "POST", value);
  expect((await call("wrong")).status).toBe(404);
  const res = await call(secret);
  expect(res.status).toBe(202);
  expect(await (await call(secret)).json()).toMatchObject({ created: false });
  const [saved] = await hub.db.select().from(job).where(eq(job.organizationId, organizationId));
  expect(saved).toMatchObject({
    agentId,
    task: expect.stringContaining("bad"),
  });
  await manage("PUT", { ...config, enabled: false });
  expect((await call(secret)).status).toBe(404);
  await manage("PUT", config);
  expect((await call(secret)).status).toBe(202);
  expect((await manage("DELETE")).status).toBe(200);
  expect((await manage("DELETE")).status).toBe(404);
  expect((await call(secret)).status).toBe(404);
});
