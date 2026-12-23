import { API } from "@lictory/shift-contracts/api";
import { NODE_API } from "@lictory/shift-contracts/node-protocol";
import { health } from "./worker/health.ts";
import { deliveries } from "./routes/deliveries.ts";
import { notifications } from "./notify/routes.ts";
import type { Auth } from "./auth/auth.ts";
import { authRoutes, limited } from "./auth/http.ts";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import { auditOnce } from "./auth/audit.ts";
import { principalOf } from "./auth/principal.ts";
import { scim } from "./auth/scim.ts";
import { ShiftError, type Hub } from "./domain/core.ts";
import { gatewayRoutes } from "./gateway/routes.ts";
import { band } from "./routes/band.ts";
import { connections } from "./routes/connections.ts";
import { consoleRoutes } from "./routes/console.ts";
import { fleet } from "./routes/fleet.ts";
import { reference } from "./routes/reference.ts";
import { install } from "./routes/install.ts";
import { jobs } from "./routes/jobs.ts";
import { failed, router } from "./routes/kit.ts";
import { lictory, lictoryAgent } from "./routes/lictory.ts";
import { live } from "./routes/live.ts";
import { mcp } from "./routes/mcp.ts";
import { models } from "./routes/models.ts";
import { nodeRoutes } from "./routes/node.ts";
import { organization } from "./routes/organization.ts";
import { environment } from "./routes/environment.ts";
import { projects } from "./routes/projects.ts";
import { publicRoutes } from "./routes/public.ts";
import { receive, triggers } from "./routes/triggers.ts";
import { usage } from "./routes/usage.ts";
import { workspaces } from "./routes/workspaces.ts";

const api = router()
  .basePath(API)
  .route("/", receive)
  .route("/", publicRoutes)
  .route("/", lictoryAgent)
  .use(limited("token", 120))
  .use(async (c, next) => {
    const { hub } = c.var;
    const by = await principalOf(hub, c.var.auth, c.req.raw.headers, c.req.method);
    c.set("principal", by);
    await next();
    const path = c.req.path.slice(API.length);
    if (c.req.method !== "GET") {
      if (c.error instanceof ShiftError && c.error.kind === "forbidden")
        await auditOnce(
          hub,
          by,
          "access.refuse",
          { kind: "address", id: `${c.req.method} ${path}` },
          { minutes: 1, data: { reason: c.error.message }, outcome: "refused" },
        );
      return;
    }
    const [, id, what] = path.match(/^\/jobs\/([^/]+)\/(events|diff|patch)$/) ?? [];
    if (id && c.res.ok)
      await auditOnce(
        hub,
        by,
        what === "events" ? "transcript.read" : "diff.read",
        { kind: "job", id },
        { minutes: 60 },
      );
  })
  .route("/", triggers)
  .route("/", deliveries)
  .route("/", notifications)
  .route("/", jobs)
  .route("/", band)
  .route("/", projects)
  .route("/", environment)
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
/** Git, webhooks and files carry more, and bound it themselves. */
const large = new RegExp(`^${API}/(?:(?:git|lictory/git|webhooks)/|jobs(?:/[^/]+/files)?$)`);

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
  app.route("/", health);
  if (hub.config.SHIFT_ROLE === "worker") return app;
  if (hub.config.SHIFT_ROLE === "gateway") return app.route("/", gatewayRoutes);
  // Before anyone is known: a body is held in memory whole.
  app.use("/api/*", (c, next) => (large.test(c.req.path) ? next() : small(c, next)));
  app.use("/cli/login", small);
  app.use("/cli/login", limited("cli"));
  app.use("/mcp", small);
  app.use("/scim/*", small);
  app.use(`${NODE_API}/enroll`, small);
  app.use("/mcp", limited("token", 120));
  app.route("/", authRoutes);
  return app
    .route("/", reference(api.routes))
    .route("/", install)
    .route("/", nodeRoutes)
    .route("/", gatewayRoutes)
    .route("/", mcp)
    .route("/", scim)
    .route("/", api)
    .route("/", consoleRoutes());
}
