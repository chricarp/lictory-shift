import { and, desc, eq } from "drizzle-orm";
import { outbox } from "../db/schema.ts";
import { actor, refresh, requireCan } from "../domain/access.ts";
import { notFound, write } from "../domain/core.ts";
import { done, router } from "./kit.ts";

export const deliveries = router()
  .get("/deliveries", async (c) => {
    const { principal, hub } = c.var;
    requireCan(principal, "manageOrganization");
    return c.json({
      failed: await hub.db
        .select({
          id: outbox.id,
          kind: outbox.kind,
          attempts: outbox.attempts,
          createdAt: outbox.createdAt,
          failedAt: outbox.runAt,
        })
        .from(outbox)
        .where(and(eq(outbox.organizationId, principal.organizationId), eq(outbox.state, "failed")))
        .orderBy(desc(outbox.runAt))
        .limit(100),
    });
  })
  .post("/deliveries/:id/retry", async (c) => {
    const { principal, hub } = c.var;
    await write(hub, principal.organizationId, async (w) => {
      const now = await refresh(w.tx, principal);
      requireCan(now, "manageOrganization");
      const id = c.req.param("id");
      const [saved] = await w.tx
        .update(outbox)
        .set({ state: "queued", attempts: 0, runAt: new Date(), error: null })
        .where(
          and(
            eq(outbox.organizationId, w.organizationId),
            eq(outbox.id, id),
            eq(outbox.state, "failed"),
          ),
        )
        .returning({ kind: outbox.kind });
      if (!saved) throw notFound("failed delivery");
      await w.audit(actor(now), "delivery.retry", { kind: "delivery", id, name: saved.kind });
      await w.notify("outbox", saved.kind);
    });
    return c.json(done);
  });
