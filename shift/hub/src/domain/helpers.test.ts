import { assignment as assignmentShape, type Harness } from "@lictory/shift-contracts";
import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { gatewayKey, jobEvent, jobRequest } from "../db/schema.ts";
import { addModel, addShop, apiOf, runJob } from "../gateway/test/attempt.ts";
import { addMember, addNode, addOrganization, openWorld } from "../test/world.ts";
import { appendEvents, claim } from "./leases.ts";
import { putProjectSecret, readEnvironment, saveEnvironment } from "./environment.ts";
import { answerRequest, startJob } from "./jobs.ts";

const { hub } = await openWorld();
const URL = "https://models.example.test";

test("each helper reaches its own model with its own key, inside the job's attempt", async () => {
  const shop = await addShop(hub);
  const helper = await addModel(hub, shop, URL, { wire: "openai-responses" });
  const lead = await addModel(hub, shop, URL, {
    wire: "anthropic-messages",
    profile: { helpers: [helper.profileId] },
  });
  const { assignment } = await runJob(hub, shop, lead.profileId);
  const { gateway, helpers } = assignmentShape.parse(assignment).profile;
  expect(helpers).toMatchObject([{ id: helper.profileId, harness: "codex", model: "big" }]);
  expect(helpers[0]!.gateway!.key).not.toBe(gateway!.key);
  const keys = await hub.db
    .select()
    .from(gatewayKey)
    .where(eq(gatewayKey.attemptId, assignment!.attemptId));
  expect(keys.map((k) => k.connectionId).toSorted()).toEqual(
    [lead.connectionId, helper.connectionId].toSorted(),
  );
});

test("a helper that cannot work now is left out and named, and the job starts", async () => {
  const org = await addOrganization(hub);
  const { node } = await addNode(hub, org.owner, org.poolId, {
    harnesses: [{ id: "claude" as Harness, version: "1" }],
  });
  const shop = { ...org, node };
  const codex = await addModel(hub, shop, URL, { wire: "openai-responses" });
  const off = await addModel(hub, shop, URL, { wire: "anthropic-messages" });
  const lead = await addModel(hub, shop, URL, {
    wire: "anthropic-messages",
    profile: { helpers: [codex.profileId, off.profileId] },
  });
  await apiOf(hub, org.owner)("POST", `/model-connections/${off.connectionId}/steps`, {
    step: "disable",
  });
  const { assignment } = await runJob(hub, shop, lead.profileId);
  const jobId = assignment!.job.id;
  expect(assignment!.profile.helpers).toEqual([]);
  const [assigned] = await hub.db
    .select()
    .from(jobEvent)
    .where(and(eq(jobEvent.jobId, jobId), eq(jobEvent.type, "assigned")));
  expect(assigned!.data.missingHelpers).toHaveLength(2);
});

test("one person's own profile helps no shared one", async () => {
  const shop = await addShop(hub);
  const mika = await addMember(hub, shop.organizationId, "member", "Mika");
  const own = await addModel(
    hub,
    shop,
    URL,
    { wire: "openai-responses", connection: { credentialKind: "person" } },
    mika,
  );
  await expect(
    addModel(hub, shop, URL, {
      wire: "anthropic-messages",
      profile: { helpers: [own.profileId] },
    }),
  ).rejects.toThrow();
});

test("a profile somebody delegates to cannot be archived away from under them", async () => {
  const shop = await addShop(hub);
  const helper = await addModel(hub, shop, URL, { wire: "openai-responses" });
  await addModel(hub, shop, URL, {
    wire: "anthropic-messages",
    profile: { helpers: [helper.profileId] },
  });
  const { status } = await apiOf(hub, shop.owner)("POST", `/profiles/${helper.profileId}/steps`, {
    step: "archive",
  });
  expect(status).toBe(409);
});

test("a request arrives whole or not at all, and its answer says which it was", async () => {
  const shop = await addShop(hub);
  const lead = await addModel(hub, shop, URL, { wire: "anthropic-messages" });
  const { assignment } = await runJob(hub, shop, lead.profileId);
  const jobId = assignment!.job.id;
  const send = (seq: number, size: number) =>
    appendEvents(hub, shop.node, assignment!.attemptId, {
      leaseToken: assignment!.leaseToken,
      events: [
        {
          seq,
          type: "request",
          at: new Date().toISOString(),
          data: {
            requestId: `r${seq}`,
            kind: "permission",
            title: "Run it",
            action: { kind: "command", request: `echo ${"x".repeat(size)} && rm -rf build` },
            agent: { id: "t2", name: "Reviewer" },
          },
        },
      ],
    });
  await send(1, 40_000);
  await expect(send(2, 100_000)).rejects.toThrow();
  const [request] = await hub.db.select().from(jobRequest).where(eq(jobRequest.jobId, jobId));
  expect((request!.action as { request: string }).request).toMatch(/ && rm -rf build$/);
  await answerRequest(hub, shop.owner, request!.id, { decision: "deny" });
  const events = await hub.db.select().from(jobEvent).where(eq(jobEvent.jobId, jobId));
  expect(events.find((e) => e.type === "request")!.data.agent).toEqual({
    id: "t2",
    name: "Reviewer",
  });
  expect(events.find((e) => e.type === "request_answered")!.data).toMatchObject({
    externalId: "r1",
    generation: 1,
  });
});

test("a project's secrets reach its attempts by scope, and nobody reads them back", async () => {
  const shop = await addShop(hub);
  const { owner } = shop;
  const projectId = shop.project.id;
  await putProjectSecret(hub, owner, projectId, "NPM_TOKEN", {
    value: "npm-secret",
    scope: "setup",
  });
  const mcpServers = {
    tickets: {
      url: "https://mcp.example.test/",
      headers: { authorization: "Bearer ${NPM_TOKEN}" },
    },
  };
  await expect(saveEnvironment(hub, owner, projectId, { mcpServers })).rejects.toThrow("NPM_TOKEN");
  // To hand it to the agent takes the value, not only the right to change the project.
  await expect(
    putProjectSecret(hub, owner, projectId, "NPM_TOKEN", { scope: "agent" }),
  ).rejects.toThrow();
  await putProjectSecret(hub, owner, projectId, "NPM_TOKEN", { value: "npm-new", scope: "agent" });
  await saveEnvironment(hub, owner, projectId, { mcpServers });
  await expect(
    putProjectSecret(hub, owner, projectId, "NPM_TOKEN", { scope: "setup" }),
  ).rejects.toThrow("tickets");
  await startJob(hub, owner, { projectId, title: "Go", task: "Go" });
  const assignment = await claim(hub, shop.node);
  expect(assignment!.environment).toMatchObject({
    mcpServers,
    secrets: [{ name: "NPM_TOKEN", value: "npm-new", scope: "agent" }],
  });
  const mika = await addMember(hub, shop.organizationId, "member", "Mika");
  const seen = await readEnvironment(hub, owner, projectId);
  expect(seen.secrets).toMatchObject([{ name: "NPM_TOKEN", scope: "agent" }]);
  expect(JSON.stringify(seen)).not.toContain("npm-new");
  await expect(readEnvironment(hub, mika, projectId)).rejects.toThrow();
});
