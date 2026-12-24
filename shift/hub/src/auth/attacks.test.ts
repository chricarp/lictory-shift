import { eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { session } from "../db/auth-schema.ts";
import { hash, logError, newSecret, write } from "../domain/core.ts";
import { configureSso } from "./oidc.ts";
import { createEnrollment, enroll } from "../domain/fleet.ts";
import { acceptInvitation, changeMember, invite } from "../domain/organizations.ts";
import { addMember, addOrganization, machine, openWorld } from "../test/world.ts";

const origin = "https://shift.test";
const { hub, app, sql } = await openWorld({ SHIFT_URL: origin, SHIFT_PROXY_HOPS: "1" });
const { owner, organizationId, poolId, project } = await addOrganization(hub);
const password = newSecret("test");
let people = 0;

/** A colleague who signed in with a password: their id, cookie and session token. */
async function signedIn(role: "admin" | "member") {
  const email = `person${++people}@example.test`;
  const { link } = await invite(hub, owner, { email, role });
  const token = new URLSearchParams(new URL(link).hash.slice(1)).get("token")!;
  await acceptInvitation(hub, { token, email, name: "Person", password });
  const response = await app.request("/api/auth/sign-in/email", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
  const { user } = await response.json();
  const [row] = await hub.db.select().from(session).where(eq(session.userId, user.id));
  return { userId: user.id as string, cookie, session: row! };
}

test("behind a proxy one client's failures lock out neither others nor hide behind made-up addresses", async () => {
  const attempt = (forwarded: string) =>
    app.request(
      "/api/v1/setup",
      {
        method: "POST",
        headers: { origin, "content-type": "application/json", "x-forwarded-for": forwarded },
        body: JSON.stringify({
          token: "wrong",
          name: "A",
          organization: "A",
          email: "a@example.test",
          password,
        }),
      },
      { incoming: { socket: { remoteAddress: "172.18.0.3" } } },
    );
  for (const client of [
    (i: number) => `192.0.2.${i}, 198.51.100.7`,
    (i: number) => `2001:4860::${i}`,
  ]) {
    const statuses: number[] = [];
    for (let i = 1; i <= 21; i++) statuses.push((await attempt(client(i))).status);
    expect(statuses.at(0)).toBe(400);
    expect(statuses.at(-1)).toBe(429);
  }
  expect((await attempt("198.51.100.8")).status).toBe(400);
});

test("a join token dies with the rights of the person who made it", async () => {
  for (const change of [null, "member"] as const) {
    const admin = await addMember(hub, organizationId, "admin");
    const { token } = await createEnrollment(hub, admin, poolId);
    await changeMember(hub, owner, admin.userId, change);
    await expect(enroll(hub, { token, name: "rogue", machine })).rejects.toMatchObject({
      kind: "unauthorized",
    });
  }
});

test("a removed person's open live stream ends before the next notice", async () => {
  const person = await signedIn("member");
  const response = await app.request("/api/v1/live", { headers: { cookie: person.cookie } });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  expect((await reader.read()).value).toContain("ready");
  await changeMember(hub, owner, person.userId, null);
  await write(hub, organizationId, (w) => w.notify("job", "jobsecret", project.id));
  let seen = "";
  const timer = setTimeout(() => void reader.cancel(), 3000);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    seen += value;
  }
  clearTimeout(timer);
  expect(seen).toBe("");
});

test("using a session never extends it", async () => {
  const person = await signedIn("member");
  const expiresAt = new Date(Date.now() + 3600_000);
  await hub.db.update(session).set({ expiresAt }).where(eq(session.id, person.session.id));
  const me = await app.request("/api/v1/me", { headers: { cookie: person.cookie } });
  expect(me.status).toBe(200);
  const [after] = await hub.db.select().from(session).where(eq(session.id, person.session.id));
  expect(after!.expiresAt).toEqual(expiresAt);
});

test("a failing database puts no session, password hash or address in the log", async () => {
  const person = await signedIn("member");
  const { link } = await invite(hub, owner, { email: "logged@example.test", role: "member" });
  const token = new URLSearchParams(new URL(link).hash.slice(1)).get("token")!;
  const lines: string[] = [];
  const spies = (["error", "warn", "log"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation((...args) => {
      lines.push(
        args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack}` : String(a))).join(" "),
      );
    }),
  );
  await sql`alter table session rename to session_away`;
  await sql`alter table account rename to account_away`;
  try {
    await app.request("/api/v1/me", { headers: { cookie: person.cookie } });
    const accepted = await app.request("/api/v1/invitations/accept", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ token, email: "logged@example.test", name: "Logged", password }),
    });
    expect(accepted.status).toBe(500);
  } finally {
    await sql`alter table session_away rename to session`;
    await sql`alter table account_away rename to account`;
    for (const spy of spies) spy.mockRestore();
  }
  const log = lines.join("\n");
  expect(log).toContain("account");
  expect(log).not.toContain(person.session.token);
  // The stored form of a password: salt and key in hex.
  expect(log).not.toMatch(/[0-9a-f]{32}:[0-9a-f]{64}/);
  expect(log).not.toContain(hash(token));
});

test("a stranger cannot make the hub hold a large body", async () => {
  for (const path of ["/api/v1/setup", "/api/auth/sign-in/email", "/node/v1/enroll"]) {
    let sent = 0;
    const response = await app.request(path, {
      method: "POST",
      headers: { origin, "content-type": "application/json", "transfer-encoding": "chunked" },
      body: new ReadableStream({
        pull(controller) {
          if (sent >= 32) return controller.close();
          sent++;
          controller.enqueue(new Uint8Array(1024 * 1024).fill(32));
        },
      }),
      duplex: "half",
    } as RequestInit);
    expect(response.status).toBe(400);
    expect(sent).toBeLessThan(8);
  }
});

test("only an owner chooses who vouches for people, owners among them", async () => {
  const admin = await addMember(hub, organizationId, "admin");
  await expect(configureSso(hub, admin, null)).rejects.toMatchObject({ kind: "forbidden" });
  await expect(configureSso(hub, owner, null)).resolves.not.toThrow();
});

// The last one here: from then on this process takes the database for gone.
test("a live stream ends when the database goes, so that the console says so", async () => {
  const person = await signedIn("member");
  const response = await app.request("/api/v1/live", { headers: { cookie: person.cookie } });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  expect((await reader.read()).value).toContain("ready");
  logError(Object.assign(new Error("away"), { code: "ECONNREFUSED", query: "" }), {});
  expect(await reader.read()).toMatchObject({ done: true });
});
