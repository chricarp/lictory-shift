import { randomBytes } from "node:crypto";
import { projectInput, type MachineReport, type OrganizationRole } from "@lictory/shift-contracts";
import type { z } from "zod";
import postgres from "postgres";
import { afterAll, inject } from "vitest";
import { createApp } from "../app.ts";
import { createAuth } from "../auth/auth.ts";
import { configSchema } from "../config.ts";
import { connect } from "../db/client.ts";
import { member, user } from "../db/auth-schema.ts";
import { pool, profile } from "../db/schema.ts";
import { loadPerson, type Person } from "../domain/access.ts";
import { newId, write, type Hub } from "../domain/core.ts";
import { createEnrollment, enroll, nodeByCredential } from "../domain/fleet.ts";
import { createOrganization } from "../domain/organizations.ts";
import { createProject } from "../domain/projects.ts";
import { and, eq } from "drizzle-orm";
import { openBus } from "../live/bus.ts";
import { adminUrl, databaseUrl } from "./database.ts";

/** A hub on its own database. Call once per test file, at the top. */
export async function openWorld(env: Record<string, string> = {}) {
  const template = inject("template");
  const name = `${template}_${randomBytes(6).toString("hex")}`;
  const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
  // Cloning takes a lock on the template, so files that start together wait for each other.
  await admin`select pg_advisory_lock(hashtext(${template}))`;
  await admin.unsafe(`create database "${name}" template "${template}"`);
  await admin`select pg_advisory_unlock(hashtext(${template}))`;
  const url = databaseUrl(name);
  const connection = connect(url, 10);
  const config = configSchema.parse({
    SHIFT_URL: "http://shift.test",
    SHIFT_DATABASE_URL: url,
    SHIFT_SECRET: "test-secret-test-secret-test-secret",
    SHIFT_ENCRYPTION_KEY: "ab".repeat(32),
    SHIFT_LOCAL_REPOSITORIES: "true",
    ...env,
  });
  const hub: Hub = { db: connection.db, config, bus: await openBus(connection.sql) };
  const auth = createAuth(config, connection.db);
  afterAll(async () => {
    await hub.bus.close();
    await connection.close();
    await admin.unsafe(`drop database if exists "${name}" with (force)`);
    await admin.end();
  });
  return { hub, auth, app: createApp(hub, auth), sql: connection.sql, url };
}

export async function addUser(hub: Hub, name: string): Promise<string> {
  const id = newId("usr");
  await hub.db.insert(user).values({
    id,
    name,
    email: `${id}@example.test`,
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  return id;
}
export async function addMember(
  hub: Hub,
  organizationId: string,
  role: OrganizationRole,
  name: string = role,
): Promise<Person> {
  const userId = await addUser(hub, name);
  await hub.db
    .insert(member)
    .values({ id: newId("mem"), organizationId, userId, role, createdAt: new Date() });
  return (await loadPerson(hub.db, organizationId, userId))!;
}

export const machine: MachineReport = {
  protocol: 1,
  version: "0.0.0",
  engineVersion: "0.1.17",
  hostname: "test",
  os: "linux",
  arch: "arm64",
  cpus: 4,
  memoryMb: 8000,
  freeMemoryMb: 6000,
  freeDiskMb: 50_000,
  slots: 4,
  isolation: "process",
  harnesses: [{ id: "claude", version: "1" }],
};

/** An organization with its owner, a profile and a project ready to run jobs. */
export async function addOrganization(hub: Hub, over: Partial<z.input<typeof projectInput>> = {}) {
  const organizationId = newId("org");
  const ownerId = await addUser(hub, "Olivia Owner");
  await write(hub, organizationId, (w) =>
    createOrganization(
      w,
      { name: "Acme", slug: organizationId, ownerUserId: ownerId },
      { kind: "person", id: ownerId, name: "Olivia Owner" },
    ),
  );
  const owner = (await loadPerson(hub.db, organizationId, ownerId))!;
  const profileId = newId("prof");
  await hub.db.insert(profile).values({
    id: profileId,
    organizationId,
    name: "Default",
    harness: "claude",
    runtimeMode: "auto-accept-edits",
  });
  const project = await createProject(hub, owner, {
    name: "Payments",
    key: "PAY",
    repository: {
      connectionId: null,
      fullName: "acme/payments",
      cloneUrl: "https://git.example.test/acme/payments.git",
    },
    defaultProfileId: profileId,
    ...over,
  } satisfies z.input<typeof projectInput>);
  const [defaultPool] = await hub.db
    .select()
    .from(pool)
    .where(and(eq(pool.organizationId, organizationId), eq(pool.isDefault, true)));
  return { organizationId, owner, profileId, project, poolId: defaultPool!.id };
}

export async function addNode(
  hub: Hub,
  owner: Person,
  poolId: string,
  over: Partial<MachineReport> = {},
  name = "node-1",
) {
  const { token } = await createEnrollment(hub, owner, poolId);
  const { credential } = await enroll(hub, { token, name, machine: { ...machine, ...over } });
  return { credential, node: await nodeByCredential(hub, credential) };
}
