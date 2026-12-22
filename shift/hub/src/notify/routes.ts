import { z } from "zod";
import { preferences, receiver } from "@lictory/shift-contracts/notifications";
import { router, body, done } from "../routes/kit.ts";
import { limited } from "../auth/http.ts";
import { requireSession } from "../domain/organizations.ts";
import { vapid } from "./push.ts";
import { listChannels, addChannel, changeChannel } from "./channels.ts";

export const notifications = router()
  .get("/notifications", async (c) => c.json(await listChannels(c.var.hub, c.var.principal)))
  .post("/notifications/key", async (c) =>
    c.json({
      key: (await vapid(c.var.hub, requireSession(c.var.principal).organizationId))
        .getPublicKey()
        .toString("base64url"),
    }),
  )
  .post("/notifications", body(z.object({ receiver, preferences })), async (c) => {
    const input = c.req.valid("json");
    return c.json(await addChannel(c.var.hub, c.var.principal, input.receiver, input.preferences));
  })
  .put("/notifications/:id", body(preferences), async (c) => {
    await changeChannel(c.var.hub, c.var.principal, c.req.param("id"), c.req.valid("json"));
    return c.json(done);
  })
  .delete("/notifications/:id", async (c) => {
    await changeChannel(c.var.hub, c.var.principal, c.req.param("id"), "remove");
    return c.json(done);
  })
  .post("/notifications/:id/test", limited("notification"), async (c) => {
    await changeChannel(c.var.hub, c.var.principal, c.req.param("id"), "test");
    return c.json(done);
  });
