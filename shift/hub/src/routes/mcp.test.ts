import type { TokenScope } from "@lictory/shift-contracts";
import { expect, test } from "vitest";
import { listAudit } from "../auth/audit.ts";
import { apiToken } from "../db/schema.ts";
import { hash, newId, newSecret } from "../domain/core.ts";
import { addOrganization, openWorld } from "../test/world.ts";

const { hub, app } = await openWorld();
const org = await addOrganization(hub);
async function client(scopes: TokenScope[], projectIds = [org.project.id]) {
  const value = newSecret("shift");
  await hub.db.insert(apiToken).values({
    id: newId("tok"),
    organizationId: org.organizationId,
    name: "agent",
    hash: hash(value),
    userId: null,
    scopes,
    projectIds,
  });
  const rpc = (method: string, params: object = {}) =>
    app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${value}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  return {
    rpc,
    use: async (name: string, given: object) =>
      (
        (await (await rpc("tools/call", { name, arguments: given })).json()) as {
          result: { isError?: true; content: [{ text: string }] };
        }
      ).result,
  };
}

test("an agent starts a job once, reads it and stops it", async () => {
  const { rpc, use } = await client(["jobs:write"]);
  expect(await (await rpc("initialize", { protocolVersion: "2025-06-18" })).json()).toMatchObject({
    result: { protocolVersion: "2025-06-18" },
  });
  expect(
    ((await (await rpc("tools/list")).json()) as { result: { tools: unknown[] } }).result.tools
      .length,
  ).toBeGreaterThan(4);
  const work = { projectId: org.project.id, title: "Fix", task: "Fix it", idempotencyKey: "a" };
  const [first, again] = [
    JSON.parse((await use("start_job", work)).content[0].text),
    JSON.parse((await use("start_job", work)).content[0].text),
  ];
  expect(again.id).toBe(first.id);
  await use("cancel_job", { jobId: first.id });
  const pull = { projectId: org.project.id, pull: 12 };
  expect((await use("start_job", pull)).content[0].text).toContain("code host");
  expect(JSON.parse((await use("read_job", { jobId: first.id })).content[0].text)).toMatchObject({
    state: "canceled",
    change: { readiness: { state: "unsupported" } },
  });
});
test("tools follow the token's scope, also before it has a project", async () => {
  const names = async (...given: Parameters<typeof client>) =>
    (
      (await (await (await client(...given)).rpc("tools/list")).json()) as {
        result: { tools: { name: string }[] };
      }
    ).result.tools.map((t) => t.name);
  expect(await names(["jobs:write"], [])).toEqual(await names(["jobs:write"]));
  expect(await names(["machines:read"])).toEqual([]);
});
test("a refusal is an answer the agent can read", async () => {
  const { rpc, use } = await client(["jobs:read"]);
  const { result } = (await (await rpc("tools/list")).json()) as {
    result: { tools: { name: string }[] };
  };
  expect(result.tools.map((t) => t.name).toSorted()).toEqual([
    "diff_job",
    "list_jobs",
    "list_projects",
    "read_job",
  ]);
  expect(await use("list_agents", { projectId: "PAY" })).toMatchObject({ isError: true });
  expect(
    await use("start_job", { projectId: org.project.id, title: "x", task: "x" }),
  ).toMatchObject({ isError: true });
  expect(await use("start_job", {})).toMatchObject({ isError: true });
  expect(await (await rpc("tools/call", { name: "constructor" })).json()).toMatchObject({
    error: { code: -32602 },
  });
  expect((await app.request("/mcp", { method: "POST", body: "{}" })).status).toBe(401);
});

test("the orchestrator can use names, resume a listing and inspect the change", async () => {
  const { use } = await client(["jobs:write"]);
  const call = async (name: string, args: object) =>
    JSON.parse((await use(name, args)).content[0].text);
  const agents = await call("list_agents", { projectId: "PAY" });
  expect(agents).toContainEqual(expect.objectContaining({ id: org.agentId }));
  const job = await call("start_job", {
    projectId: "PAY",
    agentId: "Default",
    title: "Ledger",
    task: "Check totals",
  });
  expect(job.branch).toBeTruthy();
  expect(await call("read_job", { jobId: job.name })).toMatchObject({
    id: job.id,
    requests: [],
    change: { state: expect.any(String), review: "none", blockers: expect.any(Array) },
  });
  expect(await call("diff_job", { jobId: job.name })).toMatchObject({ files: [] });
  const { entries } = await listAudit(hub, org.owner, { target: job.id, limit: 50 });
  expect(entries.map((e) => e.action)).toEqual(
    expect.arrayContaining(["transcript.read", "diff.read"]),
  );
  const listing = await call("list_jobs", { running: false, projectId: "PAY", cursor: job.id });
  expect(listing.jobs.map((j: { id: string }) => j.id)).not.toContain(job.id);
  expect(listing).toHaveProperty("next");
});
