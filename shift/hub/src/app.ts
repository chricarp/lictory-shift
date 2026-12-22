import { API } from "@lictory/shift-contracts/api";
import { sql } from "drizzle-orm";
import type { Auth } from "./auth/auth.ts";
import { principalOf } from "./auth/principal.ts";
import type { Hub } from "./domain/core.ts";
import { gatewayRoutes } from "./gateway/routes.ts";
import { connections } from "./routes/connections.ts";
import { fleet } from "./routes/fleet.ts";
import { jobs } from "./routes/jobs.ts";
import { failed, router } from "./routes/kit.ts";
import { lictory } from "./routes/lictory.ts";
import { live } from "./routes/live.ts";
import { models } from "./routes/models.ts";
import { nodeRoutes } from "./routes/node.ts";
import { organization } from "./routes/organization.ts";
import { projects } from "./routes/projects.ts";
import { publicRoutes } from "./routes/public.ts";
import { usage } from "./routes/usage.ts";
import { workspaces } from "./routes/workspaces.ts";

const api = router()
  .basePath(API)
  .route("/", publicRoutes)
  .use(async (c, next) => {
    c.set("principal", await principalOf(c.var.hub, c.var.auth, c.req.raw.headers, c.req.method));
    await next();
  })
  .route("/", jobs)
  .route("/", projects)
  .route("/", fleet)
  .route("/", models)
  .route("/", connections)
  .route("/", organization)
  .route("/", usage)
  .route("/", workspaces)
  .route("/", lictory)
  .route("/", live);

/** The type the console and the CLI build their client from. */
export type Api = typeof api;

export function createApp(hub: Hub, auth: Auth) {
  const app = router();
  app.onError(failed);
  app.notFound((c) =>
    c.json({ error: { kind: "not_found", message: "There is nothing at this address." } }, 404),
  );
  app.use(async (c, next) => {
    c.set("hub", hub);
    c.set("auth", auth);
    await next();
  });
  app.get("/healthz", (c) => c.json({ ok: true }));
  app.get("/readyz", async (c) => {
    await hub.db.execute(sql`select 1`);
    return c.json({ ok: true });
  });
  app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw));
  return app.route("/", nodeRoutes).route("/", gatewayRoutes).route("/", api);
}
