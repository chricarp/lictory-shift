import { and, eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { member } from "../db/auth-schema.ts";
import { accessLink } from "../db/schema.ts";
import { newSecret } from "../domain/core.ts";
import {
  acceptInvitation,
  cancelInvitation,
  changeMember,
  invite,
} from "../domain/organizations.ts";
import * as github from "../hosts/github.ts";
import { addOrganization, openWorld } from "../test/world.ts";

const { hub, app } = await openWorld();
const headers = { origin: hub.config.SHIFT_URL, "content-type": "application/json" };
const post = (path: string, body: unknown, extra: Record<string, string> = {}) =>
  app.request("/api/" + path, {
    method: "POST",
    headers: { ...headers, ...extra },
    body: JSON.stringify(body),
  });
const tokenOf = (link: string) => new URLSearchParams(new URL(link).hash.slice(1)).get("token")!;

test("browser failures redirect without echoing provider input, including a lost session", async () => {
  for (const [path, to] of [
    ["sso/unknown/callback", "/?error=sso"],
    ["connections/github/callback", "/settings/code-hosts?error=github"],
    ["connections/github/installed", "/settings/code-hosts?error=github"],
  ] as const) {
    const response = await app.request("/api/v1/" + path + "?error=untrusted", {
      headers: { accept: "text/html" },
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(to);
    expect(await response.text()).not.toContain("untrusted");
  }
});

test("checking reveals only availability, consumes nothing and rejects dead invitations", async () => {
  const { owner, organizationId } = await addOrganization(hub);
  const check = async (link: string, available: boolean) =>
    expect(await (await post("v1/invitations/check", { token: tokenOf(link) })).json()).toEqual({
      available,
    });
  const email = "invite@example.test";
  const issue = () => invite(hub, owner, { role: "member", email });
  const one = await issue();
  await check(one.link, true);
  await cancelInvitation(hub, owner, one.id);
  await check(one.link, false);
  const two = await issue();
  await hub.db
    .update(accessLink)
    .set({ expiresAt: new Date(0) })
    .where(and(eq(accessLink.organizationId, organizationId), eq(accessLink.id, two.id)));
  await check(two.link, false);
  const three = await issue();
  await check(three.link, true);
  await acceptInvitation(hub, {
    token: tokenOf(three.link),
    email,
    name: "Member",
    password: newSecret("test"),
  });
  await check(three.link, false);
});

test("both GitHub redirects follow the starting membership and recheck it", async () => {
  const first = await addOrganization(hub),
    second = await addOrganization(hub);
  const email = "multi@example.test",
    password = newSecret("test");
  const { link } = await invite(hub, first.owner, { email, role: "viewer" });
  await acceptInvitation(hub, { email, name: "Multi", password, token: tokenOf(link) });
  const login = await post("auth/sign-in/email", { email, password });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const { user } = await login.json();
  const organizationId = second.organizationId;
  await hub.db.insert(member).values({
    id: newSecret("mem"),
    role: "admin",
    organizationId,
    userId: user.id,
    // Password sessions use the first membership. A header cannot switch organizations.
    createdAt: new Date(0),
  });
  const base = "v1/connections/github/";
  const start = await post(
    base + "manifest",
    { baseUrl: "https://github.example.test", name: "Test" },
    { cookie, "x-shift-organization": first.organizationId },
  );
  expect(start.status).toBe(200);
  const state = new URL((await start.json()).action).searchParams.get("state")!;
  const exchange = vi.spyOn(github, "exchangeManifest").mockResolvedValue({
    appId: "1",
    slug: "demo",
    privateKey: newSecret("key"),
    webhookSecret: newSecret("hook"),
    installUrl: "https://github.example.test/?state=",
  });
  const verify = vi.spyOn(github, "verifyInstallation").mockResolvedValue(undefined);
  const get = (query: string) => app.request("/api/" + base + query, { headers: { cookie } });
  const callback = (s: string) => get("callback?code=ok&state=" + s);
  expect((await callback(state.replace(organizationId, first.organizationId))).status).toBe(400);
  expect(exchange).not.toHaveBeenCalled();
  const response = await callback(state);
  expect(response.status).toBe(302);
  const next = new URL(response.headers.get("location")!).searchParams.get("state");
  const install = () => get("installed?installation_id=1&state=" + next);
  await changeMember(hub, second.owner, user.id, "viewer");
  expect((await install()).status).toBe(403);
  expect(verify).not.toHaveBeenCalled();
  await changeMember(hub, second.owner, user.id, "admin");
  expect((await install()).headers.get("location")).toBe("/settings/code-hosts");
  expect(verify).toHaveBeenCalledOnce();
  await changeMember(hub, second.owner, user.id, null);
  expect((await install()).status).toBe(404);
});
