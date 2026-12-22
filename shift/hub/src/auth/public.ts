import { acceptInvitationInput, resetPasswordInput, setupInput } from "@lictory/shift-contracts";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Hub } from "../domain/core.ts";
import { acceptInvitation, instance, resetPassword, setup } from "../domain/organizations.ts";
import { body, done, router } from "../routes/kit.ts";
import { limited } from "./http.ts";
import { beginSso, finishSso } from "./oidc.ts";

const cookieOptions = (hub: Hub) => ({
  secure: new URL(hub.config.SHIFT_URL).protocol === "https:",
  httpOnly: true,
  sameSite: "Lax" as const,
  path: "/",
});
const flowName = (hub: Hub) => (cookieOptions(hub).secure ? "__Host-shift.oidc" : "shift.oidc");

export const publicIdentity = router()
  .get("/instance", async (c) => c.json(await instance(c.var.hub)))
  .post("/setup", limited("setup"), body(setupInput), async (c) =>
    c.json(await setup(c.var.hub, c.req.valid("json")), 201),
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
    const { hub } = c.var;
    const { url, cookie } = await beginSso(hub, c.req.param("id"));
    setCookie(c, flowName(hub), cookie, { ...cookieOptions(hub), maxAge: 600 });
    return c.redirect(url);
  })
  .post(
    "/sso/:id/start",
    limited("sso-start"),
    body(acceptInvitationInput.pick({ token: true })),
    async (c) => {
      const { hub } = c.var;
      const { url, cookie } = await beginSso(hub, c.req.param("id"), c.req.valid("json").token);
      setCookie(c, flowName(hub), cookie, { ...cookieOptions(hub), maxAge: 600 });
      return c.json({ url });
    },
  )
  .get("/sso/:id/callback", limited("sso-callback"), async (c) => {
    const { hub, auth } = c.var;
    const cookie = getCookie(c, flowName(hub));
    deleteCookie(c, flowName(hub), cookieOptions(hub));
    const result = await finishSso(hub, auth, c.req.param("id"), new URL(c.req.url).search, cookie);
    setCookie(c, result.name, result.value, { ...cookieOptions(hub), maxAge: 7 * 86400 });
    return c.redirect("/");
  });
