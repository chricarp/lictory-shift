import { expect, test } from "vitest";
import { member } from "../db/auth-schema.ts";
import { loadPerson } from "./access.ts";
import { node, project } from "../db/schema.ts";
import { machine, openWorld } from "../test/world.ts";
import { listConnections } from "./connections.ts";
import { enroll, readFleet } from "./fleet.ts";
import { setup } from "./organizations.ts";

const token = "shiftjoin-synthetic-0123456789";
const { hub } = await openWorld({
  SHIFT_SETUP_TOKEN: "setup-synthetic-0123456789",
  SHIFT_SETUP_MACHINE_TOKEN: token,
  SHIFT_SETUP_REPOSITORY: "http://localhost:4801/sample/greet.git",
});

test("a trial has its machine and its sample project once there is an owner", async () => {
  const joining = () => enroll(hub, { token, name: "here", machine });
  await expect(joining()).rejects.toMatchObject({ kind: "unauthorized" });
  const { organizationId } = await setup(hub, {
    token: "setup-synthetic-0123456789",
    name: "Olivia",
    email: "olivia@example.test",
    password: "a-long-synthetic-password",
    organization: "Acme",
  });
  const [first] = await hub.db.select().from(member);
  const owner = (await loadPerson(hub.db, organizationId, first!.userId))!;
  expect((await readFleet(hub, owner)).trialMachine).toBe("starting");
  await joining();
  expect((await readFleet(hub, owner)).trialMachine).toBeNull();
  expect(await hub.db.select().from(node)).toMatchObject([{ organizationId, name: "here" }]);
  // Its host is one like every other, so what an agent makes there can be merged.
  const [host] = await listConnections(hub, owner);
  expect(host).toMatchObject({ configured: true, config: { baseUrl: "http://localhost:4801" } });
  expect(await hub.db.select().from(project)).toMatchObject([
    { organizationId, cloneUrl: "http://localhost:4801/sample/greet.git", connectionId: host!.id },
  ]);
  // It works once, as every join token.
  await expect(joining()).rejects.toMatchObject({ kind: "unauthorized" });
});
