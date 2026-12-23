import { projectPolicy } from "@lictory/shift-contracts";
import { eq, sql } from "drizzle-orm";
import { beforeEach, expect, test } from "vitest";
import { node, project } from "../db/schema.ts";
import { addModel, addShop, type Shop } from "../gateway/test/attempt.ts";
import { addMember, addNode, addOrganization, openWorld } from "../test/world.ts";
import { admitNode, createPool, updatePool, readFleet } from "./fleet.ts";
import { startJob } from "./jobs.ts";
import { claim } from "./leases.ts";
import { createProject, readProject } from "./projects.ts";
import { readSettings, updateSettings } from "./settings.ts";
import { readJob } from "./views.ts";

const { hub } = await openWorld();
let shop: Shop;
beforeEach(async () => {
  shop = await addShop(hub);
});
const start = (profileId?: string) =>
  startJob(hub, shop.owner, { projectId: shop.project.id, title: "A", task: "B", profileId });
const floor = {
  mergeBy: "shift" as const,
  requiredChecks: [],
  protectedPaths: [],
};
const model = (over: Parameters<typeof addModel>[3] = {}) =>
  addModel(hub, shop, "https://models.example.test", over);

test("only administrators change the rules, each change is checked, and what is not named stays", async () => {
  const member = await addMember(hub, shop.organizationId, "member");
  await expect(updateSettings(hub, member, { sessionHours: 1 })).rejects.toMatchObject({
    kind: "forbidden",
  });
  await updateSettings(hub, shop.owner, { sessionHours: 8 });
  await updateSettings(hub, shop.owner, { retentionDays: 30 });
  expect((await readSettings(hub, shop.owner)).settings).toMatchObject({
    sessionHours: 8,
    retentionDays: 30,
  });
  const other = await addShop(hub);
  const { connectionId } = await addModel(hub, other, "https://models.example.test");
  await expect(
    updateSettings(hub, shop.owner, {
      floor: {
        ...floor,
        allowedHosts: null,
        personalConnections: null,
        modelConnections: [connectionId],
      },
    }),
  ).rejects.toMatchObject({ kind: "not_found" });
});

test("a new project is private where the organization says so, unless whoever creates it does", async () => {
  const add = async (key: string, over: object = {}) =>
    (
      await createProject(hub, shop.owner, {
        name: key,
        key,
        repository: {
          connectionId: null,
          fullName: `acme/${key}`,
          cloneUrl: `https://git.example.test/acme/${key}.git`,
        },
        ...over,
      })
    ).visibility;
  expect(await add("ONE")).toBe("organization");
  await updateSettings(hub, shop.owner, { privateProjects: true });
  expect(await add("TWO")).toBe("private");
  expect(await add("THREE", { visibility: "organization" })).toBe("organization");
});

test("work starts and runs only on connections the project and the organization allow", async () => {
  const [good, bad] = [await model(), await model()];
  const { job } = await start(bad.profileId);
  const allow = (modelConnections: string[] | null) =>
    updateSettings(hub, shop.owner, {
      floor: {
        ...floor,
        allowedHosts: ["*.example.test"],
        personalConnections: null,
        modelConnections,
      },
    });
  await allow([good.connectionId]);
  await expect(start(bad.profileId)).rejects.toMatchObject({ kind: "invalid" });
  // What was queued before the rule does not slip through.
  expect(await claim(hub, shop.node)).toBeNull();
  expect((await readJob(hub, shop.owner, job.id)).state).toBe("held");
  await start(good.profileId);
  const given = await claim(hub, shop.node);
  // The machine gets the hosts of the rule although the project has none of its own.
  expect(given).toMatchObject({ allowedHosts: ["*.example.test"] });
  const view = await readProject(hub, shop.owner, shop.project.id);
  expect(view.policy.allowedHosts).toBeNull();
  expect(view.effectivePolicy).toMatchObject({
    allowedHosts: ["*.example.test"],
    modelConnections: [good.connectionId],
  });
});

test("somebody's own connection needs the project's consent and the organization's", async () => {
  const own = { connection: { credentialKind: "person" as const } };
  const { profileId } = await model(own);
  const consent = (personalConnections: boolean) =>
    hub.db
      .update(project)
      .set({ policy: projectPolicy.parse({ personalConnections }) })
      .where(eq(project.id, shop.project.id));
  await consent(false);
  await expect(start(profileId)).rejects.toMatchObject({ kind: "invalid" });
  await consent(true);
  await start(profileId);
  await updateSettings(hub, shop.owner, {
    floor: { ...floor, allowedHosts: null, modelConnections: null, personalConnections: false },
  });
  await expect(start(profileId)).rejects.toMatchObject({ kind: "invalid" });
  await expect(model(own)).rejects.toMatchObject({ kind: "forbidden" });
});

test("a project runs on any admitted machine that allows it, independent of the agent", async () => {
  const org = await addOrganization(hub);
  const restricted = await createPool(hub, org.owner, { name: "Build", projectIds: [] });
  const { node: machine } = await addNode(hub, org.owner, restricted.id);
  const { job } = await startJob(hub, org.owner, {
    projectId: org.project.id,
    title: "Tests",
    task: "Run tests",
  });
  expect((await readJob(hub, org.owner, job.id)).wait?.on).toBe("machine");
  expect(await claim(hub, machine)).toBeNull();
  await updatePool(hub, org.owner, restricted.id, { name: "Build", projectIds: [org.project.id] });
  expect((await readJob(hub, org.owner, job.id)).wait?.on).toBe("slot");
  expect((await claim(hub, machine))?.job.id).toBe(job.id);
});
test("a machine gets only code that whoever let it in may read", async () => {
  const org = await addOrganization(hub);
  const admin = await addMember(hub, org.organizationId, "admin");
  const { node: machine } = await addNode(hub, admin, org.poolId);
  await hub.db.execute(sql`update project set visibility = 'private' where id = ${org.project.id}`);
  const { job } = await startJob(hub, org.owner, {
    projectId: org.project.id,
    title: "A",
    task: "B",
  });
  const waits = async () => (await readJob(hub, org.owner, job.id)).wait?.on;
  const reach = async () => (await readFleet(hub, org.owner)).nodes[0]!.reach;
  expect(await reach()).toBe("organization");
  expect(await claim(hub, machine)).toBeNull();
  expect(await waits()).toBe("machine");
  await expect(admitNode(hub, admin, machine.id)).rejects.toMatchObject({ kind: "forbidden" });
  await admitNode(hub, org.owner, machine.id);
  expect((await claim(hub, machine))?.job.id).toBe(job.id);

  const elsewhere = await addOrganization(hub);
  await expect(admitNode(hub, elsewhere.owner, machine.id)).rejects.toMatchObject({
    kind: "not_found",
  });
  const [row] = await hub.db.select().from(node).where(eq(node.id, machine.id));
  expect(row!.reach).toBe("private");
});
