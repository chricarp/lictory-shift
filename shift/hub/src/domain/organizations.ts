import { member, organization } from "../db/auth-schema.ts";
import { pool } from "../db/schema.ts";
import { newId, type Actor, type Write } from "./core.ts";

/** Creates an organization with its owner and the pool that work runs in by default. */
export async function createOrganization(
  w: Write,
  input: { name: string; slug: string; ownerUserId: string },
  by: Actor,
): Promise<void> {
  await w.tx
    .insert(organization)
    .values({ id: w.organizationId, name: input.name, slug: input.slug, createdAt: new Date() });
  await w.tx
    .insert(member)
    .values({
      id: newId("mem"),
      organizationId: w.organizationId,
      userId: input.ownerUserId,
      role: "owner",
      createdAt: new Date(),
    });
  await w.tx
    .insert(pool)
    .values({
      id: newId("pool"),
      organizationId: w.organizationId,
      name: "Default",
      isDefault: true,
    });
  await w.audit(by, "organization.create", {
    kind: "organization",
    id: w.organizationId,
    name: input.name,
  });
}
