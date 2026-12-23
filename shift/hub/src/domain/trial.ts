import { sample } from "@lictory/shift-contracts/sample";
import { and, eq } from "drizzle-orm";
import { enrollmentToken, pool } from "../db/schema.ts";
import type { Person } from "./access.ts";
import { saveConnection } from "./connections.ts";
import { hash, newId, newSecret, write, type Hub } from "./core.ts";
import { createProject } from "./projects.ts";

/**
 * What the first organization of a trial (`deploy/try.sh`) starts with: the machine beside the hub
 * may join, and the sample repository is a project.
 */
export async function prepareTrial(hub: Hub, owner: Person): Promise<void> {
  const { SHIFT_SETUP_MACHINE_TOKEN: token, SHIFT_SETUP_REPOSITORY: cloneUrl } = hub.config;
  if (token)
    await write(hub, owner.organizationId, async (w) => {
      const [first] = await w.tx
        .select({ id: pool.id, name: pool.name })
        .from(pool)
        .where(and(eq(pool.organizationId, w.organizationId), eq(pool.isDefault, true)));
      await w.tx.insert(enrollmentToken).values({
        id: newId("enr"),
        organizationId: w.organizationId,
        poolId: first!.id,
        hash: hash(token),
        createdBy: owner.userId,
        expiresAt: new Date(Date.now() + 86_400_000),
      });
      await w.audit({ kind: "person", id: owner.userId, name: owner.name }, "machine.invite", {
        kind: "pool",
        id: first!.id,
        name: first!.name,
      });
    });
  if (!cloneUrl) return;
  // The sample speaks enough of GitLab to be a code host like any other. It asks for no token.
  const { id: connectionId } = await saveConnection(hub, owner, {
    name: sample.name,
    kind: "gitlab",
    config: { baseUrl: new URL(cloneUrl).origin },
    secret: newSecret("sample"),
  });
  await createProject(hub, owner, {
    name: sample.name,
    key: sample.key,
    repository: { connectionId, fullName: sample.fullName, cloneUrl },
  });
}

export async function trialMachine(hub: Hub, org: string) {
  const token = hub.config.SHIFT_SETUP_MACHINE_TOKEN;
  if (!token) return null;
  const [invite] = await hub.db
    .select({ createdAt: enrollmentToken.createdAt, usedAt: enrollmentToken.usedAt })
    .from(enrollmentToken)
    .where(and(eq(enrollmentToken.organizationId, org), eq(enrollmentToken.hash, hash(token))));
  if (!invite || invite.usedAt) return null;
  return Date.now() - invite.createdAt.getTime() < 60000 ? "starting" : "late";
}
