import type { apiTokenInput } from "@lictory/shift-contracts";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import type { z } from "zod";
import { apiToken } from "../db/schema.ts";
import {
  actor,
  can,
  refresh,
  requireCan,
  requireProject,
  type Principal,
} from "../domain/access.ts";
import {
  databaseNow,
  hash,
  newId,
  newSecret,
  notFound,
  ShiftError,
  write,
  type Hub,
} from "../domain/core.ts";
import { requireSession } from "../domain/organizations.ts";

function visible(p: Principal) {
  const { userId } = requireSession(p);
  return and(
    eq(apiToken.organizationId, p.organizationId),
    or(
      eq(apiToken.userId, userId),
      can(p, "manageApiTokens") ? isNull(apiToken.userId) : undefined,
    ),
  );
}

const fields = {
  id: apiToken.id,
  name: apiToken.name,
  userId: apiToken.userId,
  scopes: apiToken.scopes,
  projectIds: apiToken.projectIds,
  createdAt: apiToken.createdAt,
  expiresAt: apiToken.expiresAt,
  revokedAt: apiToken.revokedAt,
  lastUsedAt: apiToken.lastUsedAt,
};
export async function listTokens(hub: Hub, p: Principal) {
  return hub.db.select(fields).from(apiToken).where(visible(p)).orderBy(apiToken.createdAt);
}

export function createToken(hub: Hub, p: Principal, input: z.infer<typeof apiTokenInput>) {
  return write(hub, p.organizationId, async (w) => {
    const person = requireSession(await refresh(w.tx, p));
    if (input.service) {
      requireCan(person, "manageApiTokens");
      if (!input.projectIds?.length)
        throw new ShiftError("invalid", "Choose projects for this service account.");
    }
    const expiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
    if (expiresAt && expiresAt <= (await databaseNow(w.tx)))
      throw new ShiftError("invalid", "Choose a future expiry.");
    if (input.scopes.includes("audit:read")) requireCan(person, "readAudit");
    if (input.scopes.includes("fleet:read")) requireCan(person, "readFleet");
    const projectIds = input.projectIds ? [...new Set(input.projectIds)] : null;
    for (const id of projectIds ?? [])
      await requireProject(
        w.tx,
        person,
        id,
        input.scopes.includes("jobs:write") ? "startJob" : "readProject",
      );
    const token = newSecret("shift");
    const scopes = [...new Set(input.scopes)];
    const id = newId("tok");
    const [item] = await w.tx
      .insert(apiToken)
      .values({
        id,
        organizationId: w.organizationId,
        userId: input.service ? null : person.userId,
        createdBy: person.userId,
        hash: hash(token),
        name: input.name,
        scopes,
        projectIds,
        expiresAt,
      })
      .returning(fields);
    await w.audit(
      actor(person),
      "token.create",
      { kind: "token", id, name: input.name },
      { service: input.service, scopes, projectIds, expiresAt },
    );
    await w.notify("settings", id);
    return { ...item!, token };
  });
}

export function revokeToken(hub: Hub, p: Principal, id: string) {
  return write(hub, p.organizationId, async (w) => {
    const person = await refresh(w.tx, p);
    const [item] = await w.tx
      .update(apiToken)
      .set({ revokedAt: sql`now()` })
      .where(and(visible(person), eq(apiToken.id, id), isNull(apiToken.revokedAt)))
      .returning(fields);
    if (!item) throw notFound("active token");
    await w.audit(actor(person), "token.revoke", { kind: "token", id, name: item.name });
    await w.notify("settings", id);
  });
}
