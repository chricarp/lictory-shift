import { and, eq, lt, sql } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import ip from "ipaddr.js";
import { z } from "zod";
import { getCookie } from "hono/cookie";
import { member, organization, session, user, verification } from "../db/auth-schema.ts";
import { sessionPerson } from "./principal.ts";
import { authLimit } from "../db/schema.ts";
import { hash, logLine, ShiftError, write, type Hub } from "../domain/core.ts";
import { body, done, router, type Env } from "../routes/kit.ts";

function checkOrigin(c: Context<Env>) {
  const origin = c.req.header("origin");
  const own = new URL(c.var.hub.config.SHIFT_URL).origin;
  if ((origin || c.req.header("cookie") || c.req.header("sec-fetch-site")) && origin !== own)
    throw new ShiftError("forbidden", `Open Shift at ${own} and try again.`);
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
const password = credentials.pick({ password: true });
const code = z.object({ code: z.string().trim().min(6).max(20) });

/** Records a sign-in, or something about a second factor, where its organization can find it. */
async function record(
  hub: Hub,
  who: { id: string } | { email: string },
  action: string,
  refusal?: { outcome: "refused" | "failed"; reason: string },
) {
  const [known] = await hub.db
    .select({ id: user.id, name: user.name, organizationId: member.organizationId })
    .from(user)
    .innerJoin(member, eq(member.userId, user.id))
    .where("id" in who ? eq(user.id, who.id) : eq(user.email, who.email))
    .limit(1);
  const [organizationId] = known
    ? [known.organizationId]
    : (await hub.db.select({ id: organization.id }).from(organization).limit(1)).map((o) => o.id);
  if (!organizationId) return;
  const subject = known ?? { id: "unknown", name: "email" in who ? who.email : "Somebody" };
  const person = { kind: "person" as const, id: subject.id, name: subject.name };
  if (refusal) {
    const { outcome: _, reason } = refusal;
    logLine("warn", "Sign-in refused", { organizationId, action, userId: subject.id, reason });
  }
  await write(hub, organizationId, (w) =>
    w.audit(person, action, person, refusal && { reason: refusal.reason }, refusal?.outcome),
  );
}

/** Lets a person in whom Better Auth knows, if their organization accepts this way of signing in. */
async function admit(c: Context<Env>, result: Response) {
  const { hub } = c.var;
  const { user: person, token } = (await result.clone().json()) as {
    user: { id: string };
    token: string;
  };
  try {
    await sessionPerson(hub, { userId: person.id, createdAt: new Date() });
  } catch (error) {
    // Signed in, but only far enough to set up the second factor that is missing.
    if (!(error instanceof ShiftError && error.kind === "second_factor")) {
      await hub.db
        .delete(session)
        .where(and(eq(session.userId, person.id), eq(session.token, token)));
      if (error instanceof ShiftError)
        await record(hub, person, "password.login", { outcome: "refused", reason: error.message });
      throw error;
    }
  }
  await hub.db.update(member).set({ signedInAt: new Date() }).where(eq(member.userId, person.id));
  await record(hub, person, "password.login");
  return pass(c, result, { user: person });
}
/** Answers with what Better Auth sets in the browser and only as much of its body as we mean to. */
function pass(c: Context<Env>, result: Response, answer: object) {
  for (const cookie of result.headers.getSetCookie())
    c.header("Set-Cookie", cookie, { append: true });
  return c.json(answer);
}

/** Whose password was right, while their code is still missing. */
async function awaited(c: Context<Env>) {
  const context = await c.var.auth.$context;
  const signed = getCookie(c, context.createAuthCookie("two_factor").name);
  const id = signed?.slice(0, signed.lastIndexOf("."));
  if (!id) return null;
  const [row] = await c.var.hub.db
    .select({ id: verification.value })
    .from(verification)
    .where(eq(verification.identifier, id));
  return row ?? null;
}

/** A signed-in person changes their own second factor. Works before the console lets them in. */
async function ownFactor(c: Context<Env>) {
  const current = await c.var.auth.api.getSession({ headers: c.req.raw.headers });
  if (!current) throw new ShiftError("unauthenticated", "Sign in to continue.");
  if (current.session.activeOrganizationId)
    throw new ShiftError("conflict", "Your identity provider asks for your second factor.");
  return { id: current.user.id };
}
const wrongPassword = () => new ShiftError("invalid", "This password is not right.");
const wrongCode = () =>
  new ShiftError("invalid", "This code is not right. Check the time on your phone and try again.");

// No catch-all dispatch to Better Auth. These are the only operations the browser can invoke.
export const authRoutes = router()
  .post("/api/auth/sign-in/email", limited("login"), body(credentials), async (c) => {
    const input = c.req.valid("json");
    const result = await c.var.auth.api.signInEmail({
      body: input,
      headers: c.req.raw.headers,
      asResponse: true,
    });
    if (!result.ok) {
      if (result.status < 500)
        await record(c.var.hub, { email: input.email }, "password.login", {
          outcome: "failed",
          reason: "The email address or the password was wrong.",
        });
      return result;
    }
    const { twoFactorRedirect } = (await result.clone().json()) as { twoFactorRedirect?: boolean };
    return twoFactorRedirect ? pass(c, result, { secondFactor: true }) : admit(c, result);
  })
  .post("/api/auth/second-factor", limited("code"), body(code), async (c) => {
    const person = await awaited(c);
    const input = {
      body: c.req.valid("json"),
      headers: c.req.raw.headers,
      asResponse: true as const,
    };
    const { api } = c.var.auth;
    const result = /^\d{6}$/.test(input.body.code)
      ? await api.verifyTOTP(input)
      : await api.verifyBackupCode(input);
    if (person && result.ok) return admit(c, result);
    if (!person)
      throw new ShiftError("unauthenticated", "This took too long. Enter your password again.");
    await record(c.var.hub, person, "password.login", {
      outcome: "failed",
      reason: "The code of the second factor was wrong.",
    });
    throw result.status === 429
      ? new ShiftError("rate_limited", "Too many wrong codes. Try again in 15 minutes.")
      : new ShiftError("unauthenticated", "This code is not right, or was used already.");
  })
  .post("/api/auth/second-factor/set-up", limited("factor"), body(password), async (c) => {
    await ownFactor(c);
    const result = await c.var.auth.api.enableTwoFactor({
      body: { ...c.req.valid("json"), method: "totp" },
      headers: c.req.raw.headers,
      asResponse: true,
    });
    if (!result.ok)
      throw (await result.json()).code === "INVALID_PASSWORD"
        ? wrongPassword()
        : new ShiftError("conflict", "You have a second factor. Remove it first.");
    const { totpURI, backupCodes } = await result.json();
    return c.json({ uri: totpURI as string, backupCodes: backupCodes as string[] });
  })
  .post("/api/auth/second-factor/confirm", limited("factor"), body(code), async (c) => {
    const person = await ownFactor(c);
    const result = await c.var.auth.api.verifyTOTP({
      body: c.req.valid("json"),
      headers: c.req.raw.headers,
      asResponse: true,
    });
    if (!result.ok) throw wrongCode();
    await record(c.var.hub, person, "second_factor.set");
    return pass(c, result, done);
  })
  .post("/api/auth/second-factor/remove", limited("factor"), body(password), async (c) => {
    const person = await ownFactor(c);
    const result = await c.var.auth.api.disableTwoFactor({
      body: c.req.valid("json"),
      headers: c.req.raw.headers,
      asResponse: true,
    });
    if (!result.ok) throw wrongPassword();
    await record(c.var.hub, person, "second_factor.remove");
    return pass(c, result, done);
  })
  .post("/api/auth/sign-out", (c) => {
    checkOrigin(c);
    return c.var.auth.api.signOut({ headers: c.req.raw.headers, asResponse: true });
  })
  .get("/api/auth/get-session", async (c) => {
    const current = await c.var.auth.api.getSession({ headers: c.req.raw.headers });
    return c.json(
      current && {
        user: { ...current.user, secondFactor: !!current.user.twoFactorEnabled },
        session: { id: current.session.id, expiresAt: current.session.expiresAt },
      },
    );
  });
