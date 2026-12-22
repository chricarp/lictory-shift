import { and, eq, lt, sql } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import ip from "ipaddr.js";
import { z } from "zod";
import { session } from "../db/auth-schema.ts";
import { sessionPerson } from "./principal.ts";
import { authLimit } from "../db/schema.ts";
import { hash, ShiftError } from "../domain/core.ts";
import { needsSetup } from "../domain/organizations.ts";
import { body, router, type Env } from "../routes/kit.ts";

function checkOrigin(c: Context<Env>) {
  const origin = c.req.header("origin");
  if (
    (origin || c.req.header("cookie") || c.req.header("sec-fetch-site")) &&
    origin !== new URL(c.var.hub.config.SHIFT_URL).origin
  )
    throw new ShiftError("forbidden", "Open Shift and try again.");
}

// Every proxy adds its caller at the right, so only as many entries as we have proxies are true.
// An IPv6 customer holds a whole /64 and counts as one caller.
function caller(c: Context<Env>) {
  const peer =
    (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket
      ?.remoteAddress ?? "local";
  const hops = c.var.hub.config.SHIFT_PROXY_HOPS;
  const forwarded = hops
    ? c.req.header("x-forwarded-for")?.split(",").at(-hops)?.trim()
    : undefined;
  const address = forwarded && ip.isValid(forwarded) ? forwarded : peer;
  if (!ip.isValid(address)) return address;
  const value = ip.process(address);
  return value instanceof ip.IPv6 ? value.parts.slice(0, 4).join(":") : value.toString();
}

// Reserve the attempt before doing expensive work. Replicas share a window and successes return
// their slot.
export function limited(action: string, maximum = 20): MiddlewareHandler<Env> {
  return async (c, next) => {
    if (action === "token" && !c.req.header("authorization")) return next();
    if (action !== "token" && c.req.method !== "GET") checkOrigin(c);
    const { db } = c.var.hub;
    const key = hash(action + ":" + caller(c));
    const expired = sql`${authLimit.expiresAt} <= now()`;
    const end = sql`date_trunc('milliseconds', now()) + interval '1 minute'`;
    const [window] = await db
      .insert(authLimit)
      .values({ key, attempts: 1, expiresAt: end })
      .onConflictDoUpdate({
        target: authLimit.key,
        set: {
          attempts: sql`case when ${expired} then 1 else ${authLimit.attempts} + 1 end`,
          expiresAt: sql`case when ${expired} then ${end} else ${authLimit.expiresAt} end`,
        },
      })
      .returning();
    if (window!.attempts > maximum) {
      c.header("Retry-After", "60");
      throw new ShiftError("rate_limited", "Too many attempts. Try again in a minute.");
    }
    await next();
    if (action === "token" ? c.res.status !== 401 : c.res.status < 400)
      await db
        .update(authLimit)
        .set({ attempts: sql`${authLimit.attempts} - 1` })
        .where(and(eq(authLimit.key, key), eq(authLimit.expiresAt, window!.expiresAt)));
    if (Math.random() < 0.01) await db.delete(authLimit).where(lt(authLimit.expiresAt, sql`now()`));
  };
}

const credentials = z.object({
  email: z.email().max(254).toLowerCase(),
  password: z.string().max(128),
  rememberMe: z.boolean().optional(),
});

// No catch-all dispatch to Better Auth. These are the only operations the browser can invoke.
export const authRoutes = router()
  .post("/api/auth/sign-in/email", limited("login"), body(credentials), async (c) => {
    const result = await c.var.auth.api.signInEmail({
      body: c.req.valid("json"),
      headers: c.req.raw.headers,
      asResponse: true,
    });
    if (!result.ok) return result;
    const { user, token } = await result.json();
    try {
      await sessionPerson(c.var.hub, user.id);
    } catch (error) {
      await c.var.hub.db
        .delete(session)
        .where(and(eq(session.userId, user.id), eq(session.token, token)));
      throw error;
    }
    for (const cookie of result.headers.getSetCookie())
      c.header("Set-Cookie", cookie, { append: true });
    return c.json({ user });
  })
  .post(
    "/api/auth/sign-up/email",
    limited("signup"),
    body(credentials.extend({ name: z.string().trim().min(1).max(120) })),
    async (c) => {
      if (!c.var.hub.config.SHIFT_SIGNUP || (await needsSetup(c.var.hub.db))) return c.notFound();
      const result = await c.var.auth.api.signUpEmail({
        body: c.req.valid("json"),
        headers: c.req.raw.headers,
        asResponse: true,
      });
      if (!result.ok) return result;
      for (const cookie of result.headers.getSetCookie())
        c.header("Set-Cookie", cookie, { append: true });
      const { user } = await result.json();
      return c.json({ user });
    },
  )
  .post("/api/auth/sign-out", (c) => {
    checkOrigin(c);
    return c.var.auth.api.signOut({ headers: c.req.raw.headers, asResponse: true });
  })
  .get("/api/auth/get-session", async (c) => {
    const current = await c.var.auth.api.getSession({ headers: c.req.raw.headers });
    return c.json(
      current && {
        user: current.user,
        session: { id: current.session.id, expiresAt: current.session.expiresAt },
      },
    );
  });
