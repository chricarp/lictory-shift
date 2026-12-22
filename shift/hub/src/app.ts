import { API } from "@lictory/shift-contracts/api";
import { NODE_API } from "@lictory/shift-contracts/node-protocol";
import { sql } from "drizzle-orm";
import type { Auth } from "./auth/auth.ts";
import { authRoutes, limited } from "./auth/http.ts";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import { principalOf } from "./auth/principal.ts";
import { ShiftError, type Hub } from "./domain/core.ts";
import { gatewayRoutes } from "./gateway/routes.ts";
import { connections } from "./routes/connections.ts";
import { consoleRoutes } from "./routes/console.ts";
import { fleet } from "./routes/fleet.ts";
import { install } from "./routes/install.ts";
import { jobs } from "./routes/jobs.ts";
import { failed, router } from "./routes/kit.ts";
import { lictory, lictoryGit } from "./routes/lictory.ts";
import { live } from "./routes/live.ts";
import { mcp } from "./routes/mcp.ts";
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
  .route("/", lictoryGit)
  .use(limited("token", 120))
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

const small = bodyLimit({
  maxSize: 1024 * 1024,
  onError: () => {
    throw new ShiftError("invalid", "This request is too large. Send less than 1 MB.");
  },
});
/** Git and webhooks carry more, and bound it themselves. */
const large = new RegExp(`^${API}/(?:git|lictory/git|webhooks)/`);

/** The type the console and the CLI build their client from. */
export type Api = typeof api;

export function createApp(hub: Hub, auth: Auth) {
  const app = router();
  app.onError(failed);
  app.use(
    secureHeaders({
      strictTransportSecurity: new URL(hub.config.SHIFT_URL).protocol === "https:",
      contentSecurityPolicy: {
        baseUri: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'self'"],
      },
      overwrite: false,
    }),
  );
  app.use("/api/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });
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
  // Before anyone is known: a body is held in memory whole.
  app.use("/api/*", (c, next) => (large.test(c.req.path) ? next() : small(c, next)));
  app.use("/mcp", small);
  app.use(`${NODE_API}/enroll`, small);
  app.use("/mcp", limited("token", 120));
  app.route("/", authRoutes);
  return app
    .route("/", install)
    .route("/", nodeRoutes)
    .route("/", gatewayRoutes)
    .route("/", mcp)
    .route("/", api)
    .route("/", consoleRoutes());
}
