import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { auditEntry, secret } from "../db/schema.ts";
import { addMember, addNode, addOrganization, openWorld } from "../test/world.ts";
import {
  deleteProjectSecret,
  putProjectSecret,
  readEnvironment,
  saveEnvironment,
  secretsAgain,
} from "./environment.ts";
import { startJob } from "./jobs.ts";
import { claim } from "./leases.ts";

const { hub } = await openWorld();
const VALUE = "a-token-nobody-reads";
const server = { command: ["tracker"], environment: { TOKEN: "${API_KEY}" } };

test("a secret reaches the project's jobs and nobody else, whatever else tells about it", async () => {
  const org = await addOrganization(hub);
  const { node } = await addNode(hub, org.owner, org.poolId);
  const id = org.project.id;
  await putProjectSecret(hub, org.owner, id, "API_KEY", { value: VALUE, scope: "agent" });
  await saveEnvironment(hub, org.owner, id, {
    services: [{ kind: "redis" }],
    mcpServers: { tracker: server },
  });
  const seen = await readEnvironment(hub, org.owner, id);
  expect(seen.secrets).toMatchObject([{ name: "API_KEY", scope: "agent" }]);
  const told = await hub.db
    .select()
    .from(auditEntry)
    .where(eq(auditEntry.organizationId, org.organizationId));
  expect(told.length).toBeGreaterThan(1);
  expect(JSON.stringify([seen, told])).not.toContain(VALUE);
  const kept = await hub.db
    .select()
    .from(secret)
    .where(
      and(eq(secret.organizationId, org.organizationId), eq(secret.purpose, "project-secret")),
    );
  expect(kept).toHaveLength(1);
  expect(kept[0]!.ciphertext.includes(VALUE)).toBe(false);

  await startJob(hub, org.owner, { projectId: id, title: "Pay", task: "Do it." });
  const { environment, secretIds, ...lease } = (await claim(hub, node))!;
  expect(environment.secrets).toEqual([{ name: "API_KEY", value: VALUE, scope: "agent" }]);
  // The node that holds the job hears them again after a crash, and no other one.
  const again = () => secretsAgain(hub, node, lease);
  expect(await again()).toEqual([{ id: secretIds[0], name: "API_KEY", value: VALUE }]);
  const other = await addNode(hub, org.owner, org.poolId);
  await expect(secretsAgain(hub, other.node, lease)).rejects.toThrow();
  await expect(secretsAgain(hub, node, { ...lease, leaseToken: "another" })).rejects.toThrow();
  expect(environment.services).toMatchObject([{ kind: "redis" }]);
  // The value stays a reference: the machine fills it in.
  expect(JSON.stringify(environment.mcpServers)).toContain("${API_KEY}");
  // Another value is another secret, so the node knows that it cannot look for the one it gave the agent.
  await putProjectSecret(hub, org.owner, id, "API_KEY", { value: "the-next-one", scope: "agent" });
  expect((await again()).map((s) => s.id)).not.toContain(secretIds[0]);
  const read = await hub.db
    .select({ actor: auditEntry.actor })
    .from(auditEntry)
    .where(
      and(
        eq(auditEntry.organizationId, org.organizationId),
        eq(auditEntry.action, "job.secrets_reread"),
      ),
    );
  expect(read.map(({ actor }) => actor)).toEqual(
    [2, 2].map(() => ({ kind: "machine", id: node.id })),
  );
});

test("only who manages a project sees or changes what is around it", async () => {
  const org = await addOrganization(hub);
  const other = await addOrganization(hub);
  const mia = await addMember(hub, org.organizationId, "member", "Mia");
  const id = org.project.id;
  for (const who of [other.owner, mia]) {
    await expect(readEnvironment(hub, who, id)).rejects.toThrow();
    await expect(saveEnvironment(hub, who, id, { image: "evil/image" })).rejects.toThrow();
    await expect(
      putProjectSecret(hub, who, id, "NPM_TOKEN", { value: VALUE, scope: "setup" }),
    ).rejects.toThrow();
  }
  expect(await readEnvironment(hub, org.owner, id)).toMatchObject({ image: null, secrets: [] });
});

test("a setup secret becomes the agent's only from somebody who knows it", async () => {
  const org = await addOrganization(hub);
  const id = org.project.id;
  const put = (what: Parameters<typeof putProjectSecret>[4]) =>
    putProjectSecret(hub, org.owner, id, "API_KEY", what);
  await expect(put({ scope: "setup" })).rejects.toThrow(/value/);
  await put({ value: VALUE, scope: "setup" });
  await expect(put({ scope: "agent" })).rejects.toThrow(/again/);
  await expect(
    saveEnvironment(hub, org.owner, id, { mcpServers: { tracker: server } }),
  ).rejects.toThrow(/only setup/);
  await put({ value: VALUE, scope: "agent" });
  await saveEnvironment(hub, org.owner, id, { mcpServers: { tracker: server } });
  // What an MCP server needs cannot go away under it.
  await expect(put({ scope: "setup" })).rejects.toThrow(/tracker/);
  await expect(deleteProjectSecret(hub, org.owner, id, "API_KEY")).rejects.toThrow(/tracker/);
  await saveEnvironment(hub, org.owner, id, {});
  await deleteProjectSecret(hub, org.owner, id, "API_KEY");
  expect((await readEnvironment(hub, org.owner, id)).secrets).toEqual([]);
});
