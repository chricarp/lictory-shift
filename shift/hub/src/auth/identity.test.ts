import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { createApp } from "../app.ts";
import { user, member } from "../db/auth-schema.ts";
import { accessLink, apiToken, projectMember, schedule } from "../db/schema.ts";
import { loadPerson, refresh } from "../domain/access.ts";
import { hash, newId, newSecret } from "../domain/core.ts";
import {
  acceptInvitation,
  changeMember,
  invite,
  requestReset,
  setupLink,
} from "../domain/organizations.ts";
import { addMember, addOrganization, openWorld } from "../test/world.ts";
import { principalOf } from "./principal.ts";
import { createAuth } from "./auth.ts";

const origin = "https://shift.test";
const { hub, app, sql } = await openWorld({ SHIFT_URL: origin });
const otherApp = createApp(hub, createAuth(hub.config, hub.db));
const password = newSecret("test");
const email = "first@example.test";
const setup = { name: "Olivia", organization: "Example", email, password };
const call = (
  path: string,
  body?: unknown,
  cookie?: string,
  method?: string,
  headers?: Record<string, string>,
) =>
  app.request("/api/" + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      origin,
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
const tokenOf = (url: string) => new URLSearchParams(new URL(url).hash.slice(1)).get("token")!;
const cookieOf = (response: Response) => response.headers.get("set-cookie")!.split(";")[0]!;
async function login(email: string, password: string) {
  const res = await call("auth/sign-in/email", { email, password });
  expect(res.status).toBe(200);
  expect(res.headers.get("set-cookie")).toMatch(/; Secure/i);
  return cookieOf(res);
}

test("replicas race for one setup transaction, with a working secure owner login", async () => {
  const initial = await call("v1/instance");
  expect(await initial.json()).toMatchObject({ needsSetup: true, signIn: { signup: false } });
  expect(initial.headers.get("x-content-type-options")).toBe("nosniff");
  const token = tokenOf((await setupLink(hub))!);
  expect((await call("v1/setup", { ...setup, token: "invalid" })).status).toBe(400);
  const responses = await Promise.all(
    [app, otherApp].map((server) =>
      server.request("/api/v1/setup", {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ ...setup, token }),
      }),
    ),
  );
  expect(responses.map((r) => r.status).toSorted()).toEqual([201, 409]);
  expect(await hub.db.select().from(user)).toHaveLength(1);
  expect(await setupLink(hub)).toBeNull();
  expect(await (await call("v1/instance")).json()).toMatchObject({ needsSetup: false });
  const cookie = await login(email, password);
  const result = await call("v1/me", undefined, cookie);
  expect(await result.json()).toMatchObject({
    person: { email },
    organization: { name: setup.organization, role: "owner" },
    capabilities: expect.arrayContaining(["manageOwners"]),
  });
  expect(
    (
      await call("v1/invitations", { email: "bad@example.test", role: "member" }, cookie, "POST", {
        origin: "https://other.test",
      })
    ).status,
  ).toBe(403);
  expect((await call("auth/sign-out", undefined, cookie, "POST")).status).toBe(200);
  expect((await call("v1/me", undefined, cookie)).status).toBe(401);
});

test("users cannot use Better Auth to bypass the domain", async () => {
  for (const path of [
    "organization/create",
    "organization/update-member-role",
    "sso/register",
    "sign-in/sso",
    "link-social",
    "change-email",
    "change-password",
    "reset-password",
    "delete-user",
    "sign-up/email",
  ])
    expect((await call("auth/" + path, { ...setup, email: "fresh@example.test" })).status).toBe(
      404,
    );
  expect((await call("auth/list-sessions")).status).toBe(404);
});

test("an invitation is email bound and single use, including concurrent redemption", async () => {
  const cookie = await login(email, password);
  const invited = "member@example.test";
  const issue = await call("v1/invitations", { email: invited, role: "member" }, cookie);
  expect(issue.status).toBe(201);
  const { link, id } = await issue.json();
  const token = tokenOf(link);
  const [stored] = await hub.db.select().from(accessLink).where(eq(accessLink.id, id));
  expect(stored?.hash).toBe(hash(token));
  expect(await (await call("v1/invitations", undefined, cookie)).text()).not.toContain(
    stored!.hash,
  );
  const redeem = { token, name: "Colleague", email: invited, password };
  expect((await call("v1/invitations/accept", { ...redeem, email })).status).toBe(400);
  const results = await Promise.all([1, 2].map(() => call("v1/invitations/accept", redeem)));
  expect(results.map((r) => r.ok).toSorted()).toEqual([false, true]);
  const joined = await login(invited, password);
  const me = await (await call("v1/me", undefined, joined)).json();
  expect(me.organization.role).toBe("member");
  expect((await call("v1/members", undefined, joined)).status).toBe(403);
  expect((await call("v1/audit", undefined, joined)).status).toBe(403);
  expect((await call("v1/tokens", { name: "audit", scopes: ["audit:read"] }, joined)).status).toBe(
    403,
  );
  expect(
    (
      await call(
        "v1/tokens",
        { name: "ci", scopes: ["jobs:read"], service: true, projectIds: ["hidden"] },
        joined,
      )
    ).status,
  ).toBe(403);
  const second = await addOrganization(hub);
  const next = await invite(hub, second.owner, { email: invited, role: "viewer" });
  const existing = { ...redeem, token: tokenOf(next.link) };
  expect(
    (await call("v1/invitations/accept", { ...existing, password: newSecret("wrong") })).status,
  ).toBe(401);
  expect(
    (await call("v1/invitations/accept", { email: invited, token: existing.token }, joined)).status,
  ).toBe(200);
  const switched = await call("v1/me", undefined, joined, "GET", {
    "x-shift-organization": second.organizationId,
  });
  expect(await switched.json()).toMatchObject({
    organization: { role: "viewer" },
    memberships: expect.any(Array),
  });
  await expect(requestReset(hub, second.owner, me.person.id)).rejects.toMatchObject({
    kind: "forbidden",
  });
});

test("expired and withdrawn invitations cannot be redeemed", async () => {
  const { owner } = await addOrganization(hub);
  const email = "expired@example.test";
  const first = await invite(hub, owner, { email, role: "admin" });
  const second = await invite(hub, owner, { email, role: "viewer" });
  await sql`update access_link set expires_at=now() where id=${second.id}`;
  for (const { link } of [first, second])
    await expect(
      acceptInvitation(hub, { token: tokenOf(link), email, password, name: "Lee" }),
    ).rejects.toMatchObject({ kind: "invalid" });
});

test("only owners control owners and two owners cannot lose both seats", async () => {
  const { owner, organizationId } = await addOrganization(hub);
  const admin = await addMember(hub, organizationId, "admin");
  await expect(
    invite(hub, admin, { email: "user@example.test", role: "owner" }),
  ).rejects.toMatchObject({ kind: "forbidden" });
  await expect(changeMember(hub, admin, admin.userId, "owner")).rejects.toMatchObject({
    kind: "forbidden",
  });
  await expect(requestReset(hub, admin, owner.userId)).rejects.toMatchObject({ kind: "forbidden" });
  await expect(changeMember(hub, admin, owner.userId, null)).rejects.toMatchObject({
    kind: "forbidden",
  });
  await expect(changeMember(hub, owner, owner.userId, null)).rejects.toMatchObject({
    kind: "conflict",
  });
  const second = await addMember(hub, organizationId, "owner");
  const both = await Promise.allSettled([
    changeMember(hub, owner, owner.userId, null),
    changeMember(hub, second, second.userId, "member"),
  ]);
  expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(
    (await hub.db.select().from(member).where(eq(member.organizationId, organizationId))).filter(
      (row) => row.role === "owner",
    ),
  ).toHaveLength(1);
});

test("password recovery consumes the link once and invalidates outstanding sessions", async () => {
  const { owner, organizationId } = await addOrganization(hub);
  const email = "recovery@example.test";
  const invitation = await invite(hub, owner, { email, role: "viewer" });
  await acceptInvitation(hub, {
    token: tokenOf(invitation.link),
    name: "Recover",
    email,
    password,
  });
  const cookie = await login(email, password);
  const { person } = await (await call("v1/me", undefined, cookie)).json();
  const recovery = await requestReset(hub, owner, person.id);
  const body = { token: tokenOf(recovery.link), password: newSecret("replacement") };
  expect((await call("v1/reset-password", body)).status).toBe(200);
  expect((await call("v1/reset-password", body)).status).toBe(400);
  expect((await call("v1/me", undefined, cookie)).status).toBe(401);
  expect((await call("auth/sign-in/email", { email, password })).status).toBe(401);
  await login(email, body.password);
  expect(await loadPerson(hub.db, organizationId, person.id)).not.toBeNull();
});

test("tokens are shown once and removal revokes access, project roles and schedules", async () => {
  const { owner, organizationId, project } = await addOrganization(hub);
  const email = "service@example.test";
  const invitation = await invite(hub, owner, { email, role: "admin" });
  await acceptInvitation(hub, {
    token: tokenOf(invitation.link),
    name: "Service",
    email,
    password,
  });
  const cookie = await login(email, password);
  const { person } = await (await call("v1/me", undefined, cookie)).json();
  const body = { name: "CI", scopes: ["jobs:read"], service: true };
  expect((await call("v1/tokens", body, cookie)).status).toBe(400);
  const other = await addOrganization(hub);
  expect(
    (await call("v1/tokens", { ...body, projectIds: [other.project.id] }, cookie)).status,
  ).toBe(404);
  const service = await (
    await call("v1/tokens", { ...body, projectIds: [project.id] }, cookie)
  ).json();
  const bearer = (token: string) =>
    call("v1/jobs", undefined, undefined, "GET", { authorization: "Bearer " + token });
  expect((await bearer(service.token)).status).toBe(200);
  const old = await principalOf(
    hub,
    createAuth(hub.config, hub.db),
    new Headers({ authorization: "Bearer " + service.token }),
    "GET",
  );
  expect(
    (
      await call(
        "v1/tokens",
        { ...body, service: false, expiresAt: "2000-01-01T00:00:00Z" },
        cookie,
      )
    ).status,
  ).toBe(400);
  const expiring = await (
    await call("v1/tokens", { ...body, service: false, expiresAt: "2099-01-01T00:00:00Z" }, cookie)
  ).json();
  await sql`update api_token set expires_at=now() where id=${expiring.id}`;
  expect((await bearer(expiring.token)).status).toBe(401);
  expect((await call("v1/tokens/" + service.id, undefined, cookie, "DELETE")).ok).toBe(true);
  expect((await bearer(service.token)).status).toBe(401);
  await expect(hub.db.transaction((tx) => refresh(tx, old))).rejects.toMatchObject({
    kind: "unauthenticated",
  });
  const personal = await (await call("v1/tokens", { ...body, service: false }, cookie)).json();
  const list = await (await call("v1/tokens", undefined, cookie)).text();
  expect(list).not.toContain(personal.token);
  expect(list).not.toContain(hash(personal.token));
  expect((await bearer(personal.token)).status).toBe(200);
  await hub.db
    .insert(projectMember)
    .values({ projectId: project.id, userId: person.id, role: "maintainer" });
  await hub.db.insert(schedule).values({
    id: newId("sch"),
    organizationId,
    ownerUserId: person.id,
    projectId: project.id,
    title: "Run",
    task: "Daily",
    cron: "0 0 * * *",
    timeZone: "UTC",
  });
  await changeMember(hub, owner, person.id, null);
  expect((await bearer(personal.token)).status).toBe(401);
  expect((await call("v1/me", undefined, cookie)).status).toBe(401);
  expect(
    (await hub.db.select().from(apiToken).where(eq(apiToken.id, personal.id)))[0]?.revokedAt,
  ).toBeTruthy();
  expect(
    await hub.db.select().from(projectMember).where(eq(projectMember.userId, person.id)),
  ).toHaveLength(0);
  expect(
    (await hub.db.select().from(schedule).where(eq(schedule.ownerUserId, person.id)))[0]?.enabled,
  ).toBe(false);
});

test("opt-in signup grants no membership or tenant selection", async () => {
  const config = { ...hub.config, SHIFT_SIGNUP: true };
  const signup = createApp({ ...hub, config }, createAuth(config, hub.db));
  const result = await signup.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({
      email: "signup@example.test",
      name: "Guest",
      password,
      activeOrganizationId: "guess",
      role: "owner",
    }),
  });
  expect(result.status).toBe(200);
  expect(await result.json()).not.toHaveProperty("token");
  expect((await call("v1/me", undefined, cookieOf(result))).status).toBe(403);
});

test("the failure limit is shared across hub processes and ignores spoofed proxy headers", async () => {
  const result = await Promise.all(
    Array.from({ length: 25 }, (_, i) =>
      (i % 2 ? app : otherApp).request("/api/v1/setup", {
        method: "POST",
        headers: { origin, "content-type": "application/json", "x-forwarded-for": "192.0.2." + i },
        body: JSON.stringify({ ...setup, token: "wrong" }),
      }),
    ),
  );
  expect(result.some((r) => r.status === 429)).toBe(true);
});

test("the private host exception is exact and cannot admit local metadata", async () => {
  const { destination } = await import("./network.ts");
  const config = { ...hub.config, SHIFT_IDENTITY_PRIVATE_HOSTS: "10.2.3.4,169.254.169.254" };
  const allowed = await destination(config, new URL("https://10.2.3.4/"));
  expect(allowed.address).toBe("10.2.3.4");
  for (const url of [
    "https://10.2.3.40/",
    "https://169.254.169.254/",
    "https://[::ffff:169.254.169.254]/",
    "http://10.2.3.4/",
  ])
    await expect(destination(config, new URL(url))).rejects.toMatchObject({ kind: "invalid" });
});
