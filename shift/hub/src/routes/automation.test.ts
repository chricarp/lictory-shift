import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { createToken } from "../auth/tokens.ts";
import { batch, job, jobInput } from "../db/schema.ts";
import { advanceBatches } from "../domain/batches.ts";
import { reserve } from "../domain/budgets.ts";
import { newSecret, own } from "../domain/core.ts";
import { claim, finished } from "../domain/leases.ts";
import { addMember, addNode, addOrganization, openWorld } from "../test/world.ts";

const { app, hub } = await openWorld();
async function setup() {
  const org = await addOrganization(hub);
  const projectId = org.project.id;
  const { token } = await createToken(hub, org.owner, {
    service: false,
    scopes: ["jobs:write", "config:write"],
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
            schema: { required: expect.arrayContaining(["projectId", "title", "task"]) },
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
  expect((await app.request("/api")).status).toBe(200);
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
  expect((await request(path + "/follow-ups", message, "m")).status).toBe(200);
  expect((await request(path + "/messages", { text: "other" }, "m")).status).toBe(409);
  expect(
    await hub.db
      .select()
      .from(jobInput)
      .where(and(eq(jobInput.organizationId, organizationId), eq(jobInput.jobId, id))),
  ).toHaveLength(1);
  expect((await (await setup()).request("/jobs/pay-1")).status).toBe(404);
});
test("only owners grant configuration and only people hold it", async () => {
  const { owner, organizationId, projectId } = await setup();
  const opts = {
    name: "config",
    service: false,
    projectIds: null,
    scopes: ["config:write" as const],
  };
  const admin = await addMember(hub, organizationId, "admin");
  await expect(createToken(hub, admin, opts)).rejects.toMatchObject({ kind: "forbidden" });
  await expect(
    createToken(hub, owner, { ...opts, projectIds: [projectId], service: true }),
  ).rejects.toMatchObject({ kind: "invalid" });
});
test("a trigger authenticates, deduplicates and never takes settings from the event", async () => {
  const { projectId, request, profileId, organizationId } = await setup();
  const secret = newSecret("test");
  const path = "/projects/" + projectId + "/triggers";
  const config = { name: "ci", template: "Fix red CI", profileId, secretEnv: "SHIFT_TRIGGER_CI" };
  const { address } = (await (
    await request(path, { ...config, secret }, undefined, "PUT")
  ).json()) as { address: string };
  expect(await (await request(path)).text()).not.toContain(secret);
  const call = (value: string) =>
    request(address.slice(7), { profileId: "bad", priority: "urgent" }, "1", "POST", value);
  expect((await call("wrong")).status).toBe(404);
  const res = await call(secret);
  expect(res.status).toBe(202);
  expect(await (await call(secret)).json()).toMatchObject({ created: false });
  const [saved] = await hub.db.select().from(job).where(eq(job.organizationId, organizationId));
  expect(saved).toMatchObject({
    priority: "normal",
    profileId,
    task: expect.stringContaining("bad"),
  });
  await request(path, { ...config, enabled: false }, undefined, "PUT");
  expect((await call(secret)).status).toBe(404);
});
test("batches are atomic, release dependencies on success and stop at limits", async () => {
  const { projectId, owner, poolId, request, organizationId } = await setup();
  const { node } = await addNode(hub, owner, poolId);
  const task = { title: "one", task: "one" };
  const start = (after: number) =>
    request("/batches", { projectId, tasks: [task, { ...task, after }] });
  expect((await start(2)).status).toBe(400);
  expect(await claim(hub, node)).toBeNull();
  const { id } = (await (await start(1)).json()) as { id: string };
  const first = (await claim(hub, node))!;
  expect(await claim(hub, node)).toBeNull();
  await finished(hub, node, first.attemptId, {
    leaseToken: first.leaseToken,
    outcome: "completed",
    summary: "done",
    error: null,
    pushed: null,
    lastSeq: 0,
    usage: null,
  });
  await advanceBatches(hub);
  expect(await claim(hub, node)).toBeTruthy();
  const scope = { organizationId, projectId, batchId: id };
  await hub.db
    .update(batch)
    .set({ limitMicroUsd: 100 })
    .where(own(batch, organizationId, id));
  expect(await reserve(hub, { id: "first", ...scope }, { tokens: 30, microUsd: 100 })).toEqual({
    held: true,
  });
  expect(await reserve(hub, { id: "second", ...scope }, { tokens: 30, microUsd: 50 })).toEqual({
    wait: true,
  });
  await hub.db
    .update(batch)
    .set({ endAt: new Date(0) })
    .where(own(batch, organizationId, id));
  await advanceBatches(hub);
  expect(await (await request("/batches/" + id)).json()).toMatchObject({
    jobs: [{ state: "completed" }, { state: "canceled" }],
  });
  expect((await (await setup()).request("/batches/" + id)).status).toBe(404);
});
