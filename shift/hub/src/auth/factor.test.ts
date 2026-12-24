import { createHmac } from "node:crypto";
import { expect, test } from "vitest";
import { newSecret } from "../domain/core.ts";
import {
  acceptInvitation,
  clearSecondFactor,
  invite,
  recoverOwner,
  resetPassword,
} from "../domain/organizations.ts";
import { updateSettings } from "../domain/settings.ts";
import { addOrganization, openWorld } from "../test/world.ts";
import { listAudit } from "./audit.ts";

const origin = "https://shift.test";
const { hub, app } = await openWorld({ SHIFT_URL: origin });
const { owner } = await addOrganization(hub);
const password = newSecret("test");
const cookies = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0]!)
    .filter((c) => !c.endsWith("="))
    .join("; ");
const call = (path: string, cookie = "", body?: unknown) =>
  app.request("/api/" + path, {
    method: body ? "POST" : "GET",
    headers: { origin, "content-type": "application/json", cookie },
    body: body ? JSON.stringify(body) : undefined,
  });
const tokenOf = (link: string) => new URLSearchParams(new URL(link).hash.slice(1)).get("token")!;
async function join(name: string, role: "admin" | "owner" | "member") {
  const email = `${name}@example.test`;
  const { link } = await invite(hub, owner, { email, role });
  await acceptInvitation(hub, { token: tokenOf(link), email, name, password });
  return email;
}
const enter = (email: string) => call("auth/sign-in/email", "", { email, password });

/** What an authenticator app shows for this `otpauth:` address. */
function codeFor(uri: string, step = 0) {
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...new URL(uri).searchParams.get("secret")!.replaceAll("=", "")]
    .map((c) => letters.indexOf(c).toString(2).padStart(5, "0"))
    .join("");
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + step));
  const mac = createHmac("sha1", key).update(counter).digest();
  const at = mac.at(-1)! & 15;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
async function setUp(cookie: string) {
  const start = await call("auth/second-factor/set-up", cookie, { password });
  expect(start.status).toBe(200);
  const { uri, backupCodes } = await start.json();
  const wrong = await call("auth/second-factor/confirm", cookie, { code: "000000" });
  expect(wrong.status).toBe(400);
  const confirmed = await call("auth/second-factor/confirm", cookie, { code: codeFor(uri) });
  expect(confirmed.status).toBe(200);
  return { uri: uri as string, backupCodes: backupCodes as string[], cookie: cookies(confirmed) };
}

test("a second factor is asked for after the password, and each backup code works once", async () => {
  const email = await join("ada", "member");
  const first = cookies(await enter(email));
  expect((await call("auth/second-factor/set-up", first, { password: "wrong" })).status).toBe(400);
  const { uri, backupCodes, cookie } = await setUp(first);
  expect((await call("v1/me", cookie)).status).toBe(200);

  const half = await enter(email);
  expect(await half.json()).toEqual({ secondFactor: true });
  const waiting = cookies(half);
  expect((await call("v1/me", waiting)).status).toBe(401);
  expect((await call("auth/second-factor", waiting, { code: "000000" })).status).toBe(401);
  const done = await call("auth/second-factor", waiting, { code: codeFor(uri, 1) });
  expect(done.status).toBe(200);
  expect((await call("v1/me", cookies(done))).status).toBe(200);

  const code = backupCodes[0]!;
  const with_ = async () => call("auth/second-factor", cookies(await enter(email)), { code });
  expect((await with_()).status).toBe(200);
  expect((await with_()).status).toBe(401);
  // Without a password first there is nothing to complete.
  expect((await call("auth/second-factor", "", { code: backupCodes[1] })).status).toBe(401);

  const { entries } = await listAudit(hub, owner, { limit: 100 });
  const seen = (action: string, outcome: string) =>
    entries.filter((e) => e.action === action && e.outcome === outcome).length;
  expect(seen("second_factor.set", "done")).toBe(1);
  expect(seen("password.login", "failed")).toBe(2);
});

test("required for administrators, it lets them only set it up; an administrator can take a lost one away", async () => {
  const [admin, colleague] = [await join("bo", "admin"), await join("cy", "member")];
  await updateSettings(hub, owner, { requireSecondFactor: true });
  expect((await call("v1/me", cookies(await enter(colleague)))).status).toBe(200);
  const early = cookies(await enter(admin));
  const refused = await call("v1/me", early);
  expect(refused.status).toBe(403);
  expect((await refused.json()).error.kind).toBe("second_factor");
  const { cookie } = await setUp(early);
  const me = await (await call("v1/me", cookie)).json();
  expect(me.person.secondFactor).toBe(true);

  const change = await app.request("/api/v1/organization/settings", {
    method: "PATCH",
    headers: { origin, "content-type": "application/json", cookie },
    body: JSON.stringify({ sessionHours: 24 }),
  });
  expect(change.status).toBe(200);
  // What the request does not name stays: the requirement still holds.
  await clearSecondFactor(hub, owner, me.person.id);
  expect((await call("v1/me", cookie)).status).toBe(403);
  await updateSettings(hub, owner, { requireSecondFactor: false });
});

test("a recovery link from the hub's machine gives an owner back their account", async () => {
  const email = await join("di", "owner");
  await setUp(cookies(await enter(email)));
  await expect(recoverOwner(hub, "ada@example.test")).rejects.toMatchObject({ kind: "not_found" });
  const { link } = await recoverOwner(hub, email);
  const fresh = newSecret("fresh");
  await resetPassword(hub, { token: tokenOf(link), password: fresh });
  const back = await call("auth/sign-in/email", "", { email, password: fresh });
  expect((await call("v1/me", cookies(back))).status).toBe(200);
});
