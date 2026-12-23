import { oidcInput } from "@lictory/shift-contracts";
import { and, desc, eq } from "drizzle-orm";
import { beforeEach, expect, test, vi } from "vitest";
import { member, session, user } from "../db/auth-schema.ts";
import { agent, auditEntry, schedule, signInProvider } from "../db/schema.ts";
import { loadPerson } from "../domain/access.ts";
import { newId, newSecret } from "../domain/core.ts";
import {
  acceptInvitation,
  changeMember,
  invite,
  settleFormer,
  setup,
} from "../domain/organizations.ts";
import { startJob } from "../domain/jobs.ts";
import { createProject, setProjectMember } from "../domain/projects.ts";
import { erasePerson, formerMembers } from "../domain/retention.ts";
import { signOnProblem, updateSettings } from "../domain/settings.ts";
import { readJob } from "../domain/views.ts";
import { identityProvider } from "../test/provider.ts";
import { addOrganization, openWorld } from "../test/world.ts";
import { guardedFetch } from "./network.ts";
import { configureSso, readSso, setScim } from "./oidc.ts";
import { createToken } from "./tokens.ts";

vi.mock(import("./network.ts"), async (original) => ({
  ...(await original()),
  destination: vi.fn(),
  guardedFetch: vi.fn(),
}));

const origin = "https://shift.test";
const setupToken = newSecret("setup");
const { hub, app, sql } = await openWorld({ SHIFT_URL: origin, SHIFT_SETUP_TOKEN: setupToken });
const password = newSecret("local");
const email = "owner@company.test";
const { organizationId } = await setup(hub, {
  organization: "Company",
  name: "Owner",
  email,
  password,
  token: setupToken,
});
const [first] = await hub.db.select().from(member).where(eq(member.organizationId, organizationId));
const owner = (await loadPerson(hub.db, organizationId, first!.userId))!;
const call = (path: string, cookie?: string, body?: unknown, method = body ? "POST" : "GET") =>
  app.request(path.startsWith("/") ? path : `/api/v1/${path}`, {
    method,
    headers: { origin, "content-type": "application/json", ...(cookie && { cookie }) },
    body: body ? JSON.stringify(body) : undefined,
  });
const cookieOf = (response: Response) => response.headers.getSetCookie().at(-1)!.split(";")[0]!;
const passwordLogin = (address: string) =>
  call("/api/auth/sign-in/email", undefined, { email: address, password });
const secondFactor = (twoFactorEnabled: boolean) =>
  hub.db.update(user).set({ twoFactorEnabled }).where(eq(user.email, email));
const tokenOf = (link: string) => new URLSearchParams(new URL(link).hash.slice(1)).get("token")!;
const roleOf = async (address: string) => {
  const [row] = await hub.db
    .select({ role: member.role })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(eq(user.email, address));
  return row?.role ?? null;
};
const lastReason = async () => (await readSso(hub, owner)).problems[0]?.reason;

const okta = "https://company.okta.test";
const tenant = "0f8fad5b-d9cb-469f-a165-70867728950e";
const entra = `https://login.microsoftonline.com/${tenant}/v2.0`;
let provider = identityProvider(okta, "shift");
const settings = (over: object = {}) =>
  oidcInput.parse({
    issuer: okta,
    clientId: "shift",
    clientSecret: newSecret("oidc"),
    domains: ["company.test"],
    mappings: [{ claim: "groups", value: "ops", role: "viewer" }],
    ...over,
  });
/** Saves settings for a provider that answers as told. */
async function configure(over: object = {}) {
  const input = settings(over);
  provider = identityProvider(input.issuer, input.clientId);
  await configureSso(hub, owner, input);
  return input;
}
/** Two projects of this company. */
async function openProjects() {
  const add = async (name: string, key: string) => {
    const repository = {
      connectionId: null,
      fullName: `acme/${key}`,
      cloneUrl: `https://git.example.test/acme/${key}.git`,
    };
    return (await createProject(hub, owner, { name, key, repository, defaultAgentId: null })).id;
  };
  return { id: await add("Payments", "PAY"), other: await add("Website", "WEB") };
}
type Answer = Parameters<typeof provider.answer>[1];
async function signIn(answer: Answer, invitation?: string) {
  const start = await call(
    `sso/${organizationId}/start`,
    undefined,
    invitation && { token: invitation },
  );
  const url = invitation ? (await start.json()).url : start.headers.get("location")!;
  const query = provider.answer(url, answer);
  return call(`sso/${organizationId}/callback?${query}`, cookieOf(start));
}
/** An owner's test from the settings page. */
async function tryIt(answer: Answer) {
  const cookie = cookieOf(await passwordLogin(email));
  const start = await call("sso/test", cookie, {});
  expect(start.status).toBe(200);
  const query = provider.answer((await start.json()).url, answer);
  const back = await call(`sso/${organizationId}/callback?${query}`, cookieOf(start));
  expect(back.status).toBe(302);
  expect(back.headers.getSetCookie().join()).not.toContain("session_token");
  return (await readSso(hub, owner)).test!;
}
const someone = (over: object = {}) => ({
  sub: "someone",
  email: "someone@company.test",
  email_verified: true,
  groups: ["ops"],
  ...over,
});

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.mocked(guardedFetch).mockImplementation((_, url) => provider.fetch(url));
});

test("a round trip binds the browser, the signature, the address and the account", async () => {
  vi.mocked(guardedFetch).mockResolvedValue(new Response("down", { status: 503 }));
  await expect(configureSso(hub, owner, settings())).rejects.toMatchObject({ kind: "invalid" });
  vi.mocked(guardedFetch).mockImplementation((_, url) => provider.fetch(url));

  const localEmail = "local@company.test";
  const invitation = await invite(hub, owner, { email: localEmail, role: "viewer" });
  await acceptInvitation(hub, {
    email: localEmail,
    name: "Local",
    password,
    token: tokenOf(invitation.link),
  });
  const { clientSecret } = await configure();
  const [stored] = await hub.db.select().from(signInProvider);
  expect(JSON.stringify(stored)).not.toContain(clientSecret);

  expect((await signIn({ token: someone(), tamper: "state" })).status).toBe(401);
  expect((await signIn({ token: someone(), tamper: "signature" })).status).toBe(401);
  expect((await signIn({ token: someone({ email_verified: false }) })).status).toBe(401);
  expect((await signIn({ token: someone({ email: "person@other.test" }) })).status).toBe(401);
  const elsewhere = await addOrganization(hub);
  await hub.db
    .update(user)
    .set({ email: "elsewhere@company.test" })
    .where(eq(user.id, elsewhere.owner.userId));
  expect((await signIn({ token: someone({ email: "elsewhere@company.test" }) })).status).toBe(401);
  expect((await readSso(hub, owner)).problems.length).toBe(5);

  const success = await signIn({ token: someone() });
  expect(success.status).toBe(302);
  const cookie = cookieOf(success);
  const me = await (await call("me", cookie)).json();
  expect(me).toMatchObject({
    organization: { role: "viewer" },
    person: { email: "someone@company.test" },
  });
  expect((await signIn({ token: someone({ groups: [] }) })).status).toBe(302);
  expect(await roleOf("someone@company.test")).toBe("viewer");
  // A role a person gave stays, whatever the claims say.
  await changeMember(hub, owner, me.person.id, "member");
  expect((await signIn({ token: someone() })).status).toBe(302);
  expect(await roleOf("someone@company.test")).toBe("member");
  expect((await signIn({ token: someone({ sub: "changed" }) })).status).toBe(401);
  expect((await signIn({ token: someone({ email: "changed@company.test" }) })).status).toBe(401);
  const linked = await signIn({ token: someone({ sub: "local", email: localEmail }) });
  expect(linked.status).toBe(302);
  expect(await roleOf(localEmail)).toBe("viewer");

  await changeMember(hub, owner, me.person.id, null);
  expect((await call("me", cookie)).status).toBe(401);
  expect((await signIn({ token: someone() })).status).toBe(401);
  const again = await invite(hub, owner, { email: "someone@company.test", role: "viewer" });
  const token = tokenOf(again.link);
  expect((await signIn({ token: someone({ sub: "wrong" }) }, token)).status).toBe(401);
  expect((await signIn({ token: someone() }, token)).status).toBe(302);
  expect((await signIn({ token: someone() }, token)).status).toBe(401);
  expect(await roleOf("someone@company.test")).toBe("viewer");
  await configureSso(hub, owner, null);
  expect((await call("me", cookieOf(linked))).status).toBe(401);
});

test("a group maps to a role in a project, and what a person gave there stays", async () => {
  const { id, other } = await openProjects();
  const inProject = { claim: "groups", value: "payments", projectId: id };
  expect(
    oidcInput.safeParse({ ...settings(), mappings: [{ ...inProject, role: "admin" }] }).success,
  ).toBe(false);
  await configure({
    mappings: [
      { ...inProject, role: "viewer" },
      { ...inProject, value: "payments-leads", role: "maintainer" },
      { ...inProject, value: "payments", projectId: "prj_of_somebody_else", role: "viewer" },
    ],
  });
  const token = { sub: "grouped", email: "grouped@company.test", email_verified: true };
  const roles = () =>
    sql`select project_id, m.role from project_member m join "user" u on u.id = m.user_id
        where u.email = ${token.email} order by project_id`;
  const come = async (groups: string[] | undefined, more: object = {}) =>
    expect((await signIn({ token: { ...token, groups, ...more } })).status).toBe(302);

  await come(["payments", "payments-leads"]);
  expect(await roles()).toEqual([{ project_id: id, role: "maintainer" }]);
  expect(await roleOf(token.email)).toBe("viewer");
  await come(["payments"]);
  expect(await roles()).toEqual([{ project_id: id, role: "viewer" }]);
  // Too many groups to say is not the same as none.
  await come(undefined, { hasgroups: true });
  expect(await roles()).toHaveLength(1);
  await come([]);
  expect(await roles()).toEqual([]);

  const [person] = await sql`select id from "user" where email = ${token.email}`;
  await setProjectMember(hub, owner, id, person!.id, "developer");
  await setProjectMember(hub, owner, other, person!.id, "viewer");
  await come(["payments-leads"]);
  await come([]);
  expect((await roles()).map((r) => r.role).toSorted()).toEqual(["developer", "viewer"]);
});

test("Okta's token without groups or a verified address is completed from userinfo", async () => {
  await configure();
  const bare = { sub: "okta-1", email: "okta@company.test" };
  expect((await signIn({ token: { sub: "okta-1" }, userinfo: null })).status).toBe(401);
  const { status } = await signIn({
    token: bare,
    userinfo: { ...bare, email_verified: true, groups: ["ops"], name: "Oona Okta" },
  });
  expect(status).toBe(302);
  expect(await roleOf("okta@company.test")).toBe("viewer");
  // Userinfo about somebody else counts for nothing.
  const other = await signIn({
    token: { sub: "okta-2" },
    userinfo: { sub: "okta-1", email: "okta@company.test", email_verified: true },
  });
  expect(other.status).toBe(401);
  // What the signed token says is never replaced.
  const lies = await signIn({
    token: { ...bare, email_verified: false },
    userinfo: { ...bare, email_verified: true, groups: ["ops"] },
  });
  expect(lies.status).toBe(401);
});

test("Entra needs no verified address from its own tenant, and does from a shared one", async () => {
  const token = { sub: "entra-1", tid: tenant, email: "entra@company.test", groups: ["ops"] };
  await configure({ issuer: entra });
  expect((await signIn({ token })).status).toBe(302);
  expect((await signIn({ token: { ...token, tid: crypto.randomUUID() } })).status).toBe(401);
  expect((await signIn({ token: { ...token, xms_edov: false } })).status).toBe(401);
  expect((await signIn({ token: { ...token, email: "guest@partner.test" } })).status).toBe(401);

  await configure({
    issuer: "https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0",
  });
  expect((await signIn({ token })).status).toBe(401);
  for (const shared of ["common", "organizations"])
    await expect(
      configure({ issuer: `https://login.microsoftonline.com/${shared}/v2.0` }),
    ).rejects.toMatchObject({ kind: "invalid" });
});

test("whoever is in too many groups keeps their role, and owners see why", async () => {
  await configure({ issuer: entra });
  const token = { sub: "entra-2", tid: tenant, email: "groups@company.test" };
  expect((await signIn({ token: { ...token, groups: ["ops"] } })).status).toBe(302);
  expect(await roleOf(token.email)).toBe("viewer");
  await sql`update audit_entry set names = null where data ? 'reason'`;
  for (const overage of [{ _claim_names: { groups: "src1" } }, { hasgroups: true }])
    expect((await signIn({ token: { ...token, ...overage } })).status).toBe(302);
  expect(await roleOf(token.email)).toBe("viewer");
  const { problems } = await readSso(hub, owner);
  expect(problems.filter((p) => p.who !== null)).toHaveLength(2);
  // Told that there are none is something else.
  expect((await signIn({ token: { ...token, groups: [] } })).status).toBe(302);
  expect(await roleOf(token.email)).toBe("viewer");
});

test("sign-on is required only after a real sign-in worked with these settings", async () => {
  const input = await configure();
  await expect(configure({ enforce: true })).rejects.toMatchObject({ kind: "conflict" });
  const kept = { ...input, clientSecret: undefined };
  const save = (over: object) => configureSso(hub, owner, { ...kept, ...over });
  await expect(save({ enforce: true })).rejects.toMatchObject({ kind: "conflict" });

  const tester = someone({ sub: "tester", email: "tester@company.test" });
  expect(await tryIt({ token: { ...tester, email_verified: false } })).toMatchObject({ ok: false });
  await expect(save({ enforce: true })).rejects.toMatchObject({ kind: "conflict" });
  expect(await tryIt({ token: tester })).toMatchObject({
    ok: true,
    email: "tester@company.test",
    role: "viewer",
  });
  // A test signs nobody in and adds nobody.
  expect(await roleOf("tester@company.test")).toBeNull();
  // Another client would have to prove itself again.
  await expect(configure({ enforce: true, clientId: "another" })).rejects.toMatchObject({
    kind: "conflict",
  });

  provider = identityProvider(input.issuer, input.clientId);

  const local = cookieOf(await passwordLogin("local@company.test"));
  expect((await call("me", local)).status).toBe(200);
  await save({ enforce: true });
  expect((await call("me", local)).status).toBe(403);
  expect((await passwordLogin("local@company.test")).status).toBe(403);
  // The provider can fail, so an owner's password still works, with a second factor.
  const byPassword = cookieOf(await passwordLogin(email));
  const half = await call("me", byPassword);
  expect([half.status, (await half.json()).error.kind]).toEqual([403, "second_factor"]);
  await secondFactor(true);
  expect((await call("me", byPassword)).status).toBe(200);
  await secondFactor(false);
});

test("a token and a schedule stop when their owner stops signing in, and a session when it is old", async () => {
  const joined = await signIn({ token: someone({ sub: "leaver", email: "leaver@company.test" }) });
  const cookie = cookieOf(joined);
  const { person } = await (await call("me", cookie)).json();
  const leaver = { ...(await loadPerson(hub.db, organizationId, person.id))!, federated: true };
  const { token } = await createToken(hub, leaver, {
    name: "CLI",
    scopes: ["jobs:read"],
    service: false,
    projectIds: null,
  });
  const bearer = () =>
    app.request("/api/v1/jobs", { headers: { authorization: `Bearer ${token}` } });
  expect((await bearer()).status).toBe(200);
  expect(await signOnProblem(hub.db, organizationId, person.id)).toBeNull();
  await sql`update member set signed_in_at = now() - interval '15 days' where user_id = ${person.id}`;
  expect((await bearer()).status).toBe(401);
  expect(await signOnProblem(hub.db, organizationId, person.id)).toEqual(expect.any(String));
  // It goes on as soon as they come back.
  await signIn({ token: someone({ sub: "leaver", email: "leaver@company.test" }) });
  expect((await bearer()).status).toBe(200);

  const byPassword = cookieOf(await passwordLogin(email));
  await secondFactor(true);
  await updateSettings(hub, owner, { sessionHours: 8 });
  expect((await call("me", cookie)).status).toBe(200);
  await sql`update session set created_at = now() - interval '9 hours' where user_id = ${person.id}`;
  expect((await call("me", cookie)).status).toBe(401);
  await updateSettings(hub, owner, { sessionHours: 168 });
  // Roles come with the sign-in, so one through the directory counts for half a day at most.
  expect((await call("me", cookie)).status).toBe(200);
  await sql`update session set created_at = now() - interval '13 hours'`;
  expect((await call("me", cookie)).status).toBe(401);
  expect((await call("me", byPassword)).status).toBe(200);
  await secondFactor(false);
});

// ---------------------------------------------------------------- directory

const scim = async (token: string, path: string, method = "GET", body?: object) => {
  const response = await app.request(`/scim/v2/${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/scim+json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
};
const find = (value: string) => `Users?filter=${encodeURIComponent(`userName eq "${value}"`)}`;

test("a directory adds people, takes everything they hold when they leave, and brings them back", async () => {
  const token = (await setScim(hub, owner, true))!;
  expect((await scim("wrong", "Users")).status).toBe(401);
  // Entra looks first, creates, and later sends booleans as words.
  expect((await scim(token, find("ada@company.test"))).body).toMatchObject({ totalResults: 0 });
  const made = await scim(token, "Users", "POST", {
    userName: "Ada@company.test",
    externalId: "ada",
    name: { givenName: "Ada", familyName: "Lovelace" },
    active: true,
  });
  expect(made).toMatchObject({
    status: 201,
    body: {
      userName: "ada@company.test",
      externalId: "ada",
      active: true,
      displayName: "Ada Lovelace",
    },
  });
  const id = made.body.id as string;
  expect((await scim(token, find("ADA@company.test"))).body.Resources).toEqual([made.body]);
  expect((await scim(token, "Users", "POST", { userName: "ada@company.test" })).status).toBe(409);
  expect((await scim(token, "Users", "POST", { userName: "x@other.test" })).status).toBe(400);

  // The person the directory made is the one who signs in, with a role from the claims.
  const signed = await signIn({ token: someone({ sub: "ada-sub", email: "ada@company.test" }) });
  expect(signed.status).toBe(302);
  expect(await roleOf("ada@company.test")).toBe("viewer");
  const person = { ...(await loadPerson(hub.db, organizationId, id))!, federated: true };
  await createToken(hub, person, {
    name: "CLI",
    scopes: ["jobs:read"],
    service: false,
    projectIds: null,
  });
  const elsewhere = await addOrganization(hub);
  await hub.db.insert(schedule).values({
    id: newId("sch"),
    organizationId,
    ownerUserId: id,
    projectId: elsewhere.project.id,
    title: "Nightly",
    task: "Run",
    cron: "0 0 * * *",
    timeZone: "UTC",
  });

  // A directory cannot say what becomes of what they made for others, so a person has to.
  await sql`update member set role = 'admin' where user_id = ${id}`;
  const [shared] = await sql`select id from project where organization_id = ${organizationId}`;
  const service = await createToken(
    hub,
    { ...person, role: "admin" },
    { name: "Deploys", scopes: ["jobs:read"], service: true, projectIds: [shared!.id] },
  );
  const asService = () =>
    app.request("/api/v1/jobs", { headers: { authorization: `Bearer ${service.token}` } });

  const agentId = newId("prof");
  await hub.db.insert(agent).values({
    id: agentId,
    organizationId,
    name: "Default",
    codingTool: "claude",
    runtimeMode: "auto-accept-edits",
  });
  const { job: theirs } = await startJob(
    hub,
    { ...person, role: "admin" },
    { projectId: shared!.id, agentId, title: "Nightly", task: "Run" },
  );
  const off = await scim(token, `Users/${id}`, "PATCH", {
    Operations: [{ op: "Replace", path: "active", value: "False" }],
  });
  expect(off).toMatchObject({ status: 200, body: { active: false } });
  expect((await readJob(hub, owner, theirs.id)).state).toBe("canceled");
  expect((await call("me", cookieOf(signed))).status).toBe(401);
  expect(
    await sql`select 1 from api_token where user_id = ${id} and revoked_at is null`,
  ).toHaveLength(0);
  expect(await sql`select 1 from schedule where owner_user_id = ${id} and enabled`).toHaveLength(0);
  expect(
    (await signIn({ token: someone({ sub: "ada-sub", email: "ada@company.test" }) })).status,
  ).toBe(401);

  expect((await asService()).status).toBe(200);
  expect((await formerMembers(hub, owner)).find((m) => m.id === id)?.made).toMatchObject([
    { kind: "token", name: "Deploys" },
  ]);
  await expect(erasePerson(hub, owner, id)).rejects.toMatchObject({ kind: "conflict" });
  await settleFormer(hub, owner, id, false);
  expect((await asService()).status).toBe(401);
  expect((await formerMembers(hub, owner)).find((m) => m.id === id)?.made).toEqual([]);

  // Okta sends the whole value without a path.
  const on = await scim(token, `Users/${id}`, "PATCH", {
    Operations: [{ op: "replace", value: { active: true, displayName: "Ada King" } }],
  });
  expect(on.body).toMatchObject({ active: true, displayName: "Ada King" });
  expect(
    (await signIn({ token: someone({ sub: "ada-sub", email: "ada@company.test" }) })).status,
  ).toBe(302);
  // An address changes with the directory, within the company's domains.
  const moved = { Operations: [{ op: "replace", path: "userName", value: "king@company.test" }] };
  expect((await scim(token, `Users/${id}`, "PATCH", moved)).body.userName).toBe(
    "king@company.test",
  );
  expect(
    (await signIn({ token: someone({ sub: "ada-sub", email: "king@company.test" }) })).status,
  ).toBe(302);
  expect((await scim(token, `Users/${id}`, "DELETE")).status).toBe(204);
  expect(await roleOf("king@company.test")).toBeNull();
  const [left] = await hub.db
    .select()
    .from(auditEntry)
    .where(
      and(eq(auditEntry.action, "member.remove"), eq(auditEntry.organizationId, organizationId)),
    )
    .orderBy(desc(auditEntry.id))
    .limit(1);
  expect(left).toMatchObject({ actor: { id: "directory" }, target: { id } });

  // Nobody of another organization exists for this directory, and the last owner stays.
  expect((await scim(token, `Users/${elsewhere.owner.userId}`)).status).toBe(404);
  expect((await scim(token, `Users/${elsewhere.owner.userId}`, "DELETE")).status).toBe(404);
  expect((await scim(token, `Users/${owner.userId}`, "DELETE")).status).toBe(409);
  await setScim(hub, owner, false);
  expect((await scim(token, "Users")).status).toBe(401);
});

test("no session outlives the sign-on settings it came from", async () => {
  await configureSso(hub, owner, null);
  expect(
    await hub.db.select().from(session).where(eq(session.activeOrganizationId, organizationId)),
  ).toHaveLength(0);
  expect(await lastReason()).toEqual(expect.any(String));
});
