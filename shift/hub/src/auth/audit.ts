import { createHmac } from "node:crypto";
import type { auditFilter, auditWebhookInput } from "@lictory/shift-contracts";
import { and, desc, eq, gte, lt, lte, sql } from "drizzle-orm";
import type { z } from "zod";
import { auditEntry, auditWebhook } from "../db/schema.ts";
import { actor, refresh, requireCan, type Principal } from "../domain/access.ts";
import { ShiftError, write, type Hub } from "../domain/core.ts";
import { lockOrganization } from "../domain/organizations.ts";
import { deleteSecret, readSecret, storeSecret } from "../domain/secrets.ts";
import type { Effects } from "../worker/outbox.ts";
import { destination, guardedFetch } from "./network.ts";

type Filter = z.infer<typeof auditFilter>;
export async function listAudit(hub: Hub, p: Principal, f: Filter) {
  requireCan(p, "readAudit");
  const rows = await hub.db
    .select()
    .from(auditEntry)
    .where(
      and(
        eq(auditEntry.organizationId, p.organizationId),
        f.actor ? sql`${auditEntry.actor}->>'id' = ${f.actor}` : undefined,
        f.action ? eq(auditEntry.action, f.action) : undefined,
        f.target ? sql`${auditEntry.target}->>'id' = ${f.target}` : undefined,
        f.from ? gte(auditEntry.at, new Date(f.from)) : undefined,
        f.to ? lte(auditEntry.at, new Date(f.to)) : undefined,
        f.cursor ? lt(auditEntry.id, f.cursor) : undefined,
      ),
    )
    .orderBy(desc(auditEntry.id))
    .limit(f.limit + 1);
  const entries = rows.slice(0, f.limit);
  return { entries, cursor: rows.length > f.limit ? entries.at(-1)!.id : null };
}

export function exportAudit(hub: Hub, p: Principal, filter: Filter) {
  requireCan(p, "readAudit");
  let cursor = filter.cursor;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const current = await refresh(hub.db, p);
      const page = await listAudit(hub, current, { ...filter, cursor, limit: 500 });
      if (page.entries.length)
        controller.enqueue(Buffer.from(page.entries.map((e) => JSON.stringify(e) + "\n").join("")));
      if (page.cursor === null) controller.close();
      else cursor = page.cursor;
    },
  });
}

export async function readWebhook(hub: Hub, p: Principal) {
  requireCan(p, "manageOrganization");
  const [hook] = await hub.db
    .select({ url: auditWebhook.url })
    .from(auditWebhook)
    .where(eq(auditWebhook.organizationId, p.organizationId));
  return hook ?? null;
}

export async function configureWebhook(
  hub: Hub,
  p: Principal,
  input: z.infer<typeof auditWebhookInput> | null,
) {
  requireCan(p, "manageOrganization");
  if (input) await destination(hub.config, new URL(input.url));
  return write(hub, p.organizationId, async (w) => {
    await lockOrganization(w);
    const by = await refresh(w.tx, p);
    requireCan(by, "manageOrganization");
    const organizationId = w.organizationId;
    const [old] = await w.tx
      .delete(auditWebhook)
      .where(eq(auditWebhook.organizationId, organizationId))
      .returning();
    if (old) await deleteSecret(w.tx, organizationId, old.secretId);
    if (input) {
      const secretId = await storeSecret(w.tx, hub.config, organizationId, "audit", input.secret);
      await w.tx.insert(auditWebhook).values({ organizationId, url: input.url, secretId });
    }
    await w.audit(actor(by), input ? "audit.webhook.set" : "audit.webhook.remove", {
      kind: "organization",
      id: organizationId,
    });
    await w.notify("settings", organizationId);
  });
}

export const auditEffects: Effects = {
  "audit.deliver": async (hub, { organizationId, payload, key }) => {
    const [hook] = await hub.db
      .select()
      .from(auditWebhook)
      .where(eq(auditWebhook.organizationId, organizationId));
    // A replacement destination never receives the previous destination's backlog.
    if (!hook || hook.secretId !== payload.secretId) return;
    const [entry] = await hub.db
      .select()
      .from(auditEntry)
      .where(
        and(
          eq(auditEntry.organizationId, organizationId),
          eq(auditEntry.id, Number(payload.entryId)),
        ),
      );
    if (!entry) throw new ShiftError("unavailable", "Audit entry unavailable. Check retention.");
    const secret = await readSecret(hub.db, hub.config, organizationId, "audit", hook.secretId);
    const body = JSON.stringify(entry);
    const signature = createHmac("sha256", secret).update(body).digest("hex");
    await guardedFetch(hub.config, new URL(hook.url), {
      method: "POST",
      body,
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": key,
        "X-Shift-Signature": `sha256=${signature}`,
      },
    }).catch(() => {
      throw new ShiftError(
        "unavailable",
        "Audit delivery failed. Check the webhook URL and server.",
      );
    });
  },
};
