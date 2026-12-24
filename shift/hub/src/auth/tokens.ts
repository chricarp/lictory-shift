import { TOKEN_DAYS, type apiTokenInput } from "@lictory/shift-contracts";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { z } from "zod";
import { user } from "../db/auth-schema.ts";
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
import { organizationRules } from "../domain/settings.ts";
import { tokenEnd } from "./principal.ts";

/** People have their own tokens; administrators see and end everybody's. Nobody sees a value again. */
function visible(p: Principal) {
  const { userId } = requireSession(p);
  return and(
    eq(apiToken.organizationId, p.organizationId),
    can(p, "manageApiTokens") ? undefined : eq(apiToken.userId, userId),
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
  const { tokenMaxDays } = await organizationRules(hub.db, p.organizationId);
  const rows = await hub.db
    .select({ ...fields, owner: user.name })
    .from(apiToken)
    .leftJoin(user, eq(user.id, apiToken.userId))
    .where(visible(p))
    .orderBy(asc(apiToken.createdAt));
  return {
    maxDays: tokenMaxDays,
    tokens: rows.map((row) => ({ ...row, expiresAt: tokenEnd(row, tokenMaxDays) })),
  };
}

export function createToken(
  hub: Hub,
  p: Principal,
  input: z.infer<typeof apiTokenInput>,
  deviceHash?: string,
) {
  return write(hub, p.organizationId, async (w) => {
    const person = requireSession(await refresh(w.tx, p));
    if (input.service) {
      requireCan(person, "manageApiTokens");
      if (!input.projectIds?.length)
        throw new ShiftError("invalid", "Choose projects for this service account.");
    }
    const now = await databaseNow(w.tx);
    const { tokenMaxDays } = await organizationRules(w.tx, w.organizationId);
    const last = tokenEnd({ createdAt: now, expiresAt: null }, tokenMaxDays);
    const expiresAt = input.expiresAt
      ? new Date(input.expiresAt)
      : tokenEnd({ createdAt: now, expiresAt: last }, TOKEN_DAYS);
    if (expiresAt <= now) throw new ShiftError("invalid", "Choose a future expiry.");
    if (expiresAt.getTime() > last.getTime() + 60_000)
      throw new ShiftError(
        "invalid",
        `Tokens of this organization live ${tokenMaxDays} days at most.`,
      );
    if (input.scopes.includes("machines:write")) {
      if (!input.service)
        throw new ShiftError("invalid", "Use a service account to operate machines.");
      requireCan(person, "manageFleet");
    }
    if (input.scopes.includes("audit:read")) requireCan(person, "readAudit");
    if (input.scopes.includes("usage:read")) requireCan(person, "readUsage");
    if (input.scopes.includes("machines:read")) requireCan(person, "readFleet");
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
        hash: deviceHash ?? hash(token),
        name: input.name,
        scopes,
        projectIds,
        expiresAt,
      })
      .onConflictDoNothing()
      .returning(fields);
    if (!item) throw new ShiftError("conflict", "This code was already used. Start login again.");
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
    await w.audit(
      actor(person),
      "token.revoke",
      { kind: "token", id, name: item.name },
      { userId: item.userId },
    );
    await w.notify("settings", id);
  });
}
