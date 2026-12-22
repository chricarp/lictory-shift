import { describe, expect, test } from "vitest";
import { apiToken } from "./db/schema.ts";
import { hash, newId, newSecret } from "./domain/core.ts";
import { readSecret, storeSecret } from "./domain/secrets.ts";
import { addMember, addNode, addOrganization, openWorld } from "./test/world.ts";
import type { TokenScope } from "@lictory/shift-contracts";

const { hub, app } = await openWorld();
const org = await addOrganization(hub);

async function token(
  scopes: TokenScope[],
  over: { userId?: string | null; projectIds?: string[] | null } = {},
) {
  const value = newSecret("shift");
  await hub.db
    .insert(apiToken)
    .values({
      id: newId("tok"),
      organizationId: org.organizationId,
      name: "CI",
      hash: hash(value),
      userId: org.owner.userId,
      scopes,
      ...over,
    });
  return value;
}
const call = (
  path: string,
  bearer: string | null,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
) =>
  app.request(path, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: {
      ...(bearer && { authorization: `Bearer ${bearer}` }),
      "content-type": "application/json",
      ...init.headers,
    },
    ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
  });

describe("the public API", () => {
  test("refuses strangers", async () => {
    expect((await call("/api/v1/jobs", null)).status).toBe(401);
    expect((await call("/api/v1/jobs", "shift_nope")).status).toBe(401);
  });
  test("starts a job once per idempotency key", async () => {
    const bearer = await token(["jobs:write"]);
    const send = () =>
      call("/api/v1/jobs", bearer, {
        body: { projectId: org.project.id, title: "Fix", task: "Fix it" },
        headers: { "idempotency-key": "one" },
      });
    const [first, second] = [await send(), await send()];
    expect([first.status, second.status]).toEqual([201, 200]);
    expect(await first.json()).toMatchObject({
      name: "PAY-1",
      state: "queued",
      source: { kind: "api" },
      steps: expect.arrayContaining(["cancel", "hold"]),
    });
  });
  test("a token does only what its scopes and projects allow", async () => {
    const reads = await token(["jobs:read"]);
    expect(
      (
        await call("/api/v1/jobs", reads, {
          body: { projectId: org.project.id, title: "x", task: "x" },
        })
      ).status,
    ).toBe(403);
    expect((await call("/api/v1/fleet", reads)).status).toBe(403);
    const elsewhere = await token(["jobs:read"], { projectIds: [] });
    expect(await (await call("/api/v1/jobs", elsewhere)).json()).toMatchObject({ jobs: [] });
    const service = await token(["jobs:write"], { userId: null, projectIds: [org.project.id] });
    expect(
      (await call(`/api/v1/projects/${org.project.id}/steps`, service, { body: { step: "pause" } }))
        .status,
    ).toBe(403);
  });
  test("says what is wrong with a body", async () => {
    const response = await call("/api/v1/jobs", await token(["jobs:write"]), {
      body: { projectId: org.project.id, title: "" },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { kind: "invalid", message: expect.stringContaining("title") },
    });
  });
  test("a private project stays hidden from colleagues who were not added", async () => {
    const hidden = await addOrganization(hub, { visibility: "private" });
    const admin = await addMember(hub, hidden.organizationId, "admin");
    const { listProjects } = await import("./domain/projects.ts");
    expect(await listProjects(hub, admin)).toEqual([]);
    expect(await listProjects(hub, hidden.owner)).toHaveLength(1);
  });
});

describe("the node protocol", () => {
  test("a waiting node gets work the moment it is queued", async () => {
    const { credential } = await addNode(hub, org.owner, org.poolId);
    await call("/node/v1/claim", credential, { body: { wait: 0, freeSlots: 1 } });
    const waiting = call("/node/v1/claim", credential, { body: { wait: 10, freeSlots: 1 } });
    const from = Date.now();
    await call("/api/v1/jobs", await token(["jobs:write"]), {
      body: { projectId: org.project.id, title: "Now", task: "x" },
    });
    expect(await (await waiting).json()).toMatchObject({ assignment: { job: { title: "Now" } } });
    expect(Date.now() - from).toBeLessThan(3000);
    const fleet = await (await call("/api/v1/fleet", await token(["fleet:read"]))).json();
    expect(fleet).toMatchObject({ nodes: [{ running: 2, online: true }] });
  });
  test("a join token works once", async () => {
    const { createEnrollment } = await import("./domain/fleet.ts");
    const { machine } = await import("./test/world.ts");
    const { token: join } = await createEnrollment(hub, org.owner, org.poolId);
    const body = { token: join, name: "n", machine };
    const both = await Promise.all([
      call("/node/v1/enroll", null, { body }),
      call("/node/v1/enroll", null, { body }),
    ]);
    expect(both.map((r) => r.status).toSorted()).toEqual([201, 401]);
  });
});

test("a stored secret opens only in its own row and organization", async () => {
  const id = await storeSecret(hub.db, hub.config, org.organizationId, "test", "hunter2");
  expect(await readSecret(hub.db, hub.config, org.organizationId, "test", id)).toBe("hunter2");
  const other = await addOrganization(hub);
  await expect(readSecret(hub.db, hub.config, other.organizationId, "test", id)).rejects.toThrow();
});
