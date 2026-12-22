import { serveGit } from "../hosts/git.ts";
import { webhook } from "../hosts/webhooks.ts";
import { bodyLimit } from "hono/body-limit";
import { publicIdentity } from "../auth/public.ts";
import { router } from "./kit.ts";

/** Routes without a signed-in person that authenticate by themselves: webhooks, setup. */
export const publicRoutes = router()
  .route("/", publicIdentity)
  .post("/webhooks/:org/:id", bodyLimit({ maxSize: 25 * 1024 * 1024 }), async (c) => {
    await webhook(c.var.hub, c.req.param("org"), c.req.param("id"), c.req.raw);
    return c.json({ ok: true }, 202);
  })
  .on(["GET", "POST", "PUT"], "/git/:org/:id/*", (c) =>
    serveGit(c.var.hub, c.req.param("org"), c.req.param("id"), c.req.raw),
  );
