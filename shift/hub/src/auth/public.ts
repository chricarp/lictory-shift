import { acceptInvitationInput, resetPasswordInput, setupInput } from "@lictory/shift-contracts";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Hub } from "../domain/core.ts";
import {
  acceptInvitation,
  instance,
  invitationAvailable,
  resetPassword,
  setup,
} from "../domain/organizations.ts";
import { body, done, router, type Env } from "../routes/kit.ts";
import { SESSION_SECONDS } from "./auth.ts";
import { limited } from "./http.ts";
import { beginSso, finishSso } from "./oidc.ts";

const cookieOptions = (hub: Hub) => ({
  secure: new URL(hub.config.SHIFT_URL).protocol === "https:",
  httpOnly: true,
  sameSite: "Lax" as const,
  path: "/",
});
const flowName = (hub: Hub) => (cookieOptions(hub).secure ? "__Host-shift.oidc" : "shift.oidc");
/** Keeps what the provider's answer must match with the browser that asked. */
export const rememberFlow = (c: Context<Env>, cookie: string) =>
  setCookie(c, flowName(c.var.hub), cookie, { ...cookieOptions(c.var.hub), maxAge: 600 });

// Include failures before the handler, such as missing cookies or invalid query parameters.
const browserFailure =
  (location: string): import("hono").MiddlewareHandler<Env> =>
  async (c, next) => {
    await next();
    if (
      c.req.method === "GET" &&
      c.res.status >= 400 &&
      c.req.header("accept")?.includes("text/html")
    )
      c.res = c.redirect(location);
  };
export const publicIdentity = router()
  .use("/sso/:id/*", browserFailure("/?error=sso"))
  .use("/connections/github/*", browserFailure("/settings/code-hosts?error=github"))
  .get("/instance", async (c) => c.json(await instance(c.var.hub)))
  .post("/setup", limited("setup"), body(setupInput), async (c) =>
    c.json(await setup(c.var.hub, c.req.valid("json")), 201),
  )
  .post(
    "/invitations/check",
    limited("invitation-check"),
    body(acceptInvitationInput.pick({ token: true })),
    async (c) =>
      c.json({ available: await invitationAvailable(c.var.hub, c.req.valid("json").token) }),
  )
  .post("/invitations/accept", limited("invitation"), body(acceptInvitationInput), async (c) => {
    const current = await c.var.auth.api.getSession({ headers: c.req.raw.headers });
    return c.json(
      await acceptInvitation(
        c.var.hub,
        c.req.valid("json"),
        current?.session.activeOrganizationId ? undefined : current?.user.id,
      ),
    );
  })
  .post("/reset-password", limited("reset"), body(resetPasswordInput), async (c) => {
    await resetPassword(c.var.hub, c.req.valid("json"));
    return c.json(done);
  })
  .get("/sso/:id/start", limited("sso-start"), async (c) => {
    const { url, cookie } = await beginSso(c.var.hub, c.req.param("id"));
    rememberFlow(c, cookie);
    return c.redirect(url);
  })
  .post(
    "/sso/:id/start",
    limited("sso-start"),
    body(acceptInvitationInput.pick({ token: true })),
    async (c) => {
      const { url, cookie } = await beginSso(c.var.hub, c.req.param("id"), {
        invitation: c.req.valid("json").token,
      });
      rememberFlow(c, cookie);
      return c.json({ url });
    },
  )
  .get("/sso/:id/callback", limited("sso-callback"), async (c) => {
    const { hub, auth } = c.var;
    const cookie = getCookie(c, flowName(hub));
    deleteCookie(c, flowName(hub), cookieOptions(hub));
    const result = await finishSso(hub, auth, c.req.param("id"), new URL(c.req.url).search, cookie);
    if (!result) return c.redirect("/settings/single-sign-on");
    setCookie(c, result.name, result.value, { ...cookieOptions(hub), maxAge: SESSION_SECONDS });
    return c.redirect("/");
  });
