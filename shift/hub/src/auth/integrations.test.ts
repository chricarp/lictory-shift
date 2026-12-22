import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { resolveTxt } from "node:dns/promises";
import { oidcInput } from "@lictory/shift-contracts";
import { eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { member, user } from "../db/auth-schema.ts";
import { auditEntry, outbox, signInProvider } from "../db/schema.ts";
import { loadPerson } from "../domain/access.ts";
import { newSecret, write } from "../domain/core.ts";
import { acceptInvitation, changeMember, invite, setup } from "../domain/organizations.ts";
import { addOrganization, openWorld } from "../test/world.ts";
import { drainOutbox } from "../worker/outbox.ts";
import { auditEffects, configureWebhook } from "./audit.ts";
import { allowedAddress, guardedFetch } from "./network.ts";
import { configureSso, records, testSso } from "./oidc.ts";

vi.mock(import("node:dns/promises"), async (original) => ({
  ...(await original()),
  resolveTxt: vi.fn(),
}));
vi.mock(import("./network.ts"), async (original) => ({
  ...(await original()),
  destination: vi.fn(),
  guardedFetch: vi.fn(),
}));

const origin = "https://shift.test";
const token = newSecret("setup");
const { hub, app, sql } = await openWorld({ SHIFT_URL: origin, SHIFT_SETUP_TOKEN: token });
const password = newSecret("local");
const email = "owner@company.test";
const { organizationId } = await setup(hub, {
  organization: "Company",
  name: "Owner",
  email,
  password,
  token,
});
const [first] = await hub.db.select().from(member).where(eq(member.organizationId, organizationId));
const owner = (await loadPerson(hub.db, organizationId, first!.userId))!;
const request = (path: string, cookie?: string, org?: string) =>
  app.request("/api/v1/" + path, {
    headers: {
      ...(cookie && { cookie }),
      ...(org && { "x-shift-organization": org }),
    },
  });
const cookieOf = (response: Response) => response.headers.getSetCookie().at(-1)!.split(";")[0]!;
const passwordLogin = async (email: string) =>
  app.request("/api/auth/sign-in/email", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });

test("private destinations need permission and metadata remains forbidden", () => {
  for (const address of [
    "169.254.169.254",
    "::ffff:169.254.169.254",
    "fe80::1",
    "fd00:ec2::254",
    "127.0.0.1",
    "::1",
    "100.100.100.200",
    "168.63.129.16",
  ])
    expect(allowedAddress(address, true)).toBe(false);
  for (const address of ["10.1.1.1", "::ffff:192.168.3.4", "fd01::12"]) {
    expect(allowedAddress(address, false)).toBe(false);
    expect(allowedAddress(address, true)).toBe(true);
  }
  expect(allowedAddress("1.1.1.1", false)).toBe(true);
});

test("an OIDC round trip verifies the signature, state, email, domain, account binding and organization", async () => {
  const issuer = "https://id.company.test";
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const input = oidcInput.parse({
    issuer,
    clientId: "shift",
    clientSecret: newSecret("oidc"),
    domains: ["company.test"],
    mappings: [{ claim: "groups", value: "ops", role: "operator" }],
    enforce: true,
  });
  const remote = vi.mocked(guardedFetch);
  let idToken = "";
  remote.mockImplementation(async (_, url, init) => {
    if (url.pathname === "/.well-known/openid-configuration")
      return Response.json({
        issuer,
        authorization_endpoint: issuer + "/authorize",
        token_endpoint: issuer + "/token",
        jwks_uri: issuer + "/keys",
        id_token_signing_alg_values_supported: ["RS256"],
      });
    if (url.pathname === "/keys")
      return Response.json({
        keys: [{ ...publicKey.export({ format: "jwk" }), kid: "1", alg: "RS256" }],
      });
    if (url.pathname === "/token" && new URLSearchParams(String(init?.body)).get("code_verifier"))
      return Response.json({
        id_token: idToken,
        token_type: "Bearer",
        access_token: newSecret("test"),
      });
    throw new Error("Unexpected request");
  });
  const proof = records(hub, owner, input)[0]!;
  vi.mocked(resolveTxt).mockResolvedValue([]);
  expect((await testSso(hub, owner, input)).verified).toBe(false);
  await expect(configureSso(hub, owner, input)).rejects.toMatchObject({ kind: "invalid" });
  vi.mocked(resolveTxt).mockResolvedValue([[proof.value]]);
  const localEmail = "local@company.test";
  const invitation = await invite(hub, owner, { email: localEmail, role: "viewer" });
  await acceptInvitation(hub, {
    email: localEmail,
    name: "Local",
    password,
    token: new URLSearchParams(new URL(invitation.link).hash.slice(1)).get("token")!,
  });
  const old = cookieOf(await passwordLogin(localEmail));
  await configureSso(hub, owner, input);
  const [stored] = await hub.db
    .select()
    .from(signInProvider)
    .where(eq(signInProvider.organizationId, organizationId));
  expect(JSON.stringify(stored)).not.toContain(input.clientSecret);
  expect((await request("me", old)).status).toBe(403);
  expect((await passwordLogin(localEmail)).status).toBe(403);
  expect((await request("me", cookieOf(await passwordLogin(email)))).status).toBe(200);

  const subject = "example";
  const signin = async (
    over: Record<string, unknown> = {},
    invalid?: "state" | "signature",
    invitation?: string,
  ) => {
    const path = "sso/" + organizationId + "/start";
    const start = invitation
      ? await app.request("/api/v1/" + path, {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify({ token: invitation }),
        })
      : await request(path);
    expect(start.status).toBe(invitation ? 200 : 302);
    const params = new URL(invitation ? (await start.json()).url : start.headers.get("location")!)
      .searchParams;
    expect(params.get("code_challenge_method")).toBe("S256");
    const now = Math.floor(Date.now() / 1000);
    const encode = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const claims = {
      iss: issuer,
      aud: input.clientId,
      iat: now,
      exp: now + 60,
      sub: subject,
      nonce: params.get("nonce"),
      email: "someone@company.test",
      email_verified: true,
      groups: ["ops"],
      ...over,
    };
    const body = encode({ alg: "RS256", kid: "1" }) + "." + encode(claims);
    const signature = sign("RSA-SHA256", Buffer.from(body), privateKey);
    if (invalid === "signature") signature[0] = signature[0]! ^ 1;
    idToken = body + "." + signature.toString("base64url");
    const query = new URLSearchParams({
      code: newSecret("code"),
      state: invalid === "state" ? "wrong" : params.get("state")!,
    });
    return request(`sso/${organizationId}/callback?${query}`, cookieOf(start));
  };
  expect((await signin({}, "state")).status).toBe(401);
  expect((await signin({}, "signature")).status).toBe(401);
  expect((await signin({ email_verified: false })).status).toBe(401);
  expect((await signin({ email: "person@other.test" })).status).toBe(401);
  const elsewhere = await addOrganization(hub);
  await hub.db
    .update(user)
    .set({ email: "elsewhere@company.test" })
    .where(eq(user.id, elsewhere.owner.userId));
  expect((await signin({ email: "elsewhere@company.test" })).status).toBe(401);
  const success = await signin();
  expect(success.status).toBe(302);
  const session = cookieOf(success);
  const me = await (await request("me", session)).json();
  expect(me).toMatchObject({
    organization: { role: "operator" },
    person: { email: "someone@company.test" },
  });
  expect((await signin({ groups: [] })).status).toBe(302);
  expect((await loadPerson(hub.db, organizationId, me.person.id))?.role).toBe("viewer");
  await changeMember(hub, owner, me.person.id, "member");
  expect((await signin()).status).toBe(302);
  expect((await loadPerson(hub.db, organizationId, me.person.id))?.role).toBe("member");
  expect((await signin({ sub: "changed" })).status).toBe(401);
  expect((await signin({ email: "changed@company.test" })).status).toBe(401);
  const linked = await signin({ sub: "local", email: localEmail });
  expect(linked.status).toBe(302);
  expect(await (await request("me", cookieOf(linked))).json()).toMatchObject({
    organization: { role: "viewer" },
  });
  await hub.db.insert(member).values({
    id: newSecret("mem"),
    userId: me.person.id,
    organizationId: elsewhere.organizationId,
    role: "admin",
    createdAt: new Date(),
  });
  expect((await request("me", session, elsewhere.organizationId)).status).toBe(403);
  await changeMember(hub, owner, me.person.id, null);
  expect((await request("me", session)).status).toBe(401);
  expect((await signin()).status).toBe(401);
  const again = await invite(hub, owner, { email: me.person.email, role: "viewer" });
  const token = new URLSearchParams(new URL(again.link).hash.slice(1)).get("token")!;
  expect((await signin({ sub: "wrong" }, undefined, token)).status).toBe(401);
  expect((await signin({}, undefined, token)).status).toBe(302);
  expect((await signin({}, undefined, token)).status).toBe(401);
  expect((await loadPerson(hub.db, organizationId, me.person.id))?.role).toBe("viewer");
  await configureSso(hub, owner, null);
  expect((await request("me", cookieOf(linked))).status).toBe(401);
});

test("the audit export streams only the requested tenant and filter, with stable cursors", async () => {
  const cookie = cookieOf(await passwordLogin(email));
  const other = await addOrganization(hub);
  for (const org of [organizationId, other.organizationId])
    await write(hub, org, async (w) => {
      for (let i = 0; i < 3; i++)
        await w.audit(
          { id: "one", name: "Example", kind: "system" },
          "example.action",
          { kind: "job", id: "target" },
          { i },
        );
    });
  const filters =
    "actor=one&action=example.action&target=target&from=2010-01-01T00:00:00Z&to=2099-01-01T00:00:00Z";
  const page = await (await request("audit?limit=2&" + filters, cookie)).json();
  expect(page.entries).toHaveLength(2);
  const rest = await (await request("audit?cursor=" + page.cursor + "&" + filters, cookie)).json();
  expect(rest.entries).toHaveLength(1);
  expect(rest.cursor).toBeNull();
  const response = await request("audit/export?" + filters, cookie);
  expect(response.headers.get("content-type")).toContain("application/x-ndjson");
  const rows = (await response.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(rows).toEqual([...page.entries, ...rest.entries]);
  expect(rows.every((r) => r.organizationId === organizationId)).toBe(true);
});

test("outbox retries an uncertain delivery with a stable signature and idempotency key", async () => {
  const remote = vi.mocked(guardedFetch);
  remote
    .mockReset()
    .mockRejectedValueOnce(new Error("lost response"))
    .mockResolvedValue(new Response());
  const secret = newSecret("siem");
  await configureWebhook(hub, owner, { url: "https://siem.test/events", secret });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await drainOutbox(hub, auditEffects)).toBe(1);
  } finally {
    log.mockRestore();
  }
  const [pending] = await hub.db.select().from(outbox).where(eq(outbox.kind, "audit.deliver"));
  expect(pending?.state).toBe("queued");
  expect(JSON.stringify(pending)).not.toContain(secret);
  await sql`update outbox set run_at=now() where id=${pending!.id}`;
  expect(await drainOutbox(hub, auditEffects)).toBe(1);
  expect(remote.mock.calls[0]?.[2]).toEqual(remote.mock.calls[1]?.[2]);
  const init = remote.mock.calls[1]![2]!;
  expect(init.headers).toMatchObject({
    "X-Shift-Signature":
      "sha256=" + createHmac("sha256", secret).update(String(init.body)).digest("hex"),
    "Idempotency-Key": pending!.key,
  });
  const [entry] = await hub.db
    .select()
    .from(auditEntry)
    .where(eq(auditEntry.id, Number(pending!.payload.entryId)));
  expect(JSON.parse(String(init.body))).toEqual(JSON.parse(JSON.stringify(entry)));
  await write(hub, organizationId, (w) =>
    w.audit({ id: "test", name: "Test", kind: "system" }, "pending", { kind: "test", id: "test" }),
  );
  await configureWebhook(hub, owner, null);
  await drainOutbox(hub, auditEffects);
  expect(remote).toHaveBeenCalledTimes(2);
});
