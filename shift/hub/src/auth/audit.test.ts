import { createHmac } from "node:crypto";
import { sql as drizzleSql } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { newSecret, write } from "../domain/core.ts";
import { acceptInvitation, changeMember, invite } from "../domain/organizations.ts";
import { ERASED, erasePerson, formerMembers } from "../domain/retention.ts";
import { addOrganization, openWorld } from "../test/world.ts";
import {
  configureWebhook,
  deliverAudit,
  exportAudit,
  listAudit,
  readWebhook,
  retryWebhook,
  verifyAudit,
} from "./audit.ts";
import { guardedFetch } from "./network.ts";

vi.mock(import("./network.ts"), async (original) => ({
  ...(await original()),
  destination: vi.fn(),
  guardedFetch: vi.fn(),
}));

const origin = "https://shift.test";
const { hub, app, sql } = await openWorld({ SHIFT_URL: origin });
const { owner, organizationId } = await addOrganization(hub);
const password = newSecret("test");
const request = (path: string, cookie?: string, body?: unknown, method = body ? "POST" : "GET") =>
  app.request("/api/" + path, {
    method,
    headers: { origin, "content-type": "application/json", ...(cookie && { cookie }) },
    body: body ? JSON.stringify(body) : undefined,
  });
const login = (email: string, given = password) =>
  request("auth/sign-in/email", undefined, { email, password: given });
async function join(name: string, role: "admin" | "member") {
  const email = `${name.toLowerCase()}@example.test`;
  const { link } = await invite(hub, owner, { email, role });
  const token = new URLSearchParams(new URL(link).hash.slice(1)).get("token")!;
  await acceptInvitation(hub, { token, email, name, password });
  const response = await login(email);
  const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
  return { email, cookie, userId: (await response.json()).user.id as string };
}
const example = (org: string, n: number) =>
  write(hub, org, async (w) => {
    for (let i = 0; i < n; i++)
      await w.audit(
        { id: "one", name: "Example", kind: "system" },
        "example.action",
        { kind: "job", id: "target", name: "A job" },
        { i },
      );
  });
const all = { limit: 100 };

test("the export streams only the requested organization and filter, and is recorded", async () => {
  const other = await addOrganization(hub);
  for (const org of [organizationId, other.organizationId]) await example(org, 3);
  const filter = {
    actor: "one",
    action: "example.action",
    target: "target",
    from: "2010-01-01T00:00:00Z",
    to: "2099-01-01T00:00:00Z",
  };
  const page = await listAudit(hub, owner, { ...filter, limit: 2 });
  expect(page.entries).toHaveLength(2);
  const rest = await listAudit(hub, owner, { ...filter, limit: 2, cursor: page.cursor! });
  expect(rest.entries).toHaveLength(1);
  expect(rest.cursor).toBeNull();
  const text = await new Response(await exportAudit(hub, owner, { ...filter, limit: 2 })).text();
  const rows = text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(rows).toEqual(JSON.parse(JSON.stringify([...page.entries, ...rest.entries])));
  expect(rows.every((r) => r.organizationId === organizationId)).toBe(true);
  const [exported] = (await listAudit(hub, owner, { ...all, action: "audit.export" })).entries;
  expect(exported).toMatchObject({ actor: { id: owner.userId, name: "Olivia Owner" } });
});

test("what somebody only read can be left out, and is there unless it is", async () => {
  await example(organizationId, 1);
  await write(hub, organizationId, (w) =>
    w.audit({ id: "one", name: "Example", kind: "system" }, "diff.read", { kind: "job", id: "t" }),
  );
  const actions = async (reads?: "false") =>
    (await listAudit(hub, owner, { ...all, ...(reads && { reads }) })).entries.map((e) => e.action);
  expect(await actions()).toEqual(expect.arrayContaining(["diff.read", "example.action"]));
  const rest = await actions("false");
  expect(rest).toContain("example.action");
  expect(rest).not.toContain("diff.read");
});

test("sign-ins, refusals and reads of a transcript are in the log, once per window", async () => {
  const { email, cookie, userId } = await join("Mia", "member");
  expect((await login(email, "not the password")).status).toBe(401);
  expect((await login("nobody@example.test", "not the password")).status).toBe(401);
  for (let i = 0; i < 3; i++)
    expect((await request("v1/members/" + userId, cookie, undefined, "DELETE")).status).toBe(403);
  const { entries } = await listAudit(hub, owner, all);
  const found = (action: string, outcome: string) =>
    entries.filter((e) => e.action === action && e.outcome === outcome);
  expect(found("password.login", "done").map((e) => e.actor.id)).toEqual([userId]);
  expect(found("password.login", "failed").map((e) => e.actor)).toMatchObject([
    { id: "unknown", name: "nobody@example.test" },
    { id: userId, name: "Mia" },
  ]);
  expect(found("access.refuse", "refused")).toHaveLength(1);
  expect(JSON.stringify(entries)).not.toContain("not the password");
});

test("receivers get every entry once and in order, however long they were away", async () => {
  const remote = vi.mocked(guardedFetch);
  const secret = newSecret("siem");
  const header = { name: "Authorization", value: "Splunk 123" };
  await configureWebhook(hub, owner, { url: "https://siem.test/events", secret, header });
  await example(organizationId, 3);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  // The first is taken, the second is lost on the way.
  remote
    .mockResolvedValueOnce(new Response())
    .mockResolvedValueOnce(new Response())
    .mockRejectedValue(new Error("Connection refused"));
  await deliverAudit(hub);
  expect(await readWebhook(hub, owner)).toMatchObject({
    waiting: 2,
    problem: "Connection refused",
    failingSince: expect.any(Date),
  });
  // Many failures later it still tries, and says so only once in the log.
  for (let i = 0; i < 12; i++) {
    await deliverAudit(hub);
    await retryWebhook(hub, owner);
  }
  await deliverAudit(hub);
  expect(log).toHaveBeenCalledTimes(1);
  log.mockRestore();
  expect(JSON.stringify(await readWebhook(hub, owner))).not.toContain(secret);
  const taken: { seq: number; data: { i?: number } }[] = [];
  remote.mockReset().mockImplementation(async (_, __, init) => {
    const body = String(init!.body);
    expect(init!.headers).toMatchObject({
      Authorization: "Splunk 123",
      "X-Shift-Signature": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    });
    taken.push(JSON.parse(body));
    return new Response();
  });
  await retryWebhook(hub, owner);
  // Two hubs at once send nothing twice.
  await Promise.all([deliverAudit(hub), deliverAudit(hub)]);
  expect(taken.map((e) => e.data.i)).toEqual([1, 2]);
  expect(taken[1]!.seq).toBe(taken[0]!.seq + 1);
  expect(await readWebhook(hub, owner)).toMatchObject({ waiting: 0, problem: null });
  // It hears that it goes, and nothing after that.
  await configureWebhook(hub, owner, null);
  await example(organizationId, 1);
  await deliverAudit(hub);
  expect(taken).toHaveLength(3);
  expect(taken[2]).toMatchObject({ action: "audit.webhook.change", actor: { id: owner.userId } });
});

test("a receiver goes only after it took everything, or the log says that it did not", async () => {
  const remote = vi.mocked(guardedFetch).mockReset();
  const { owner, organizationId } = await addOrganization(hub);
  const got: Record<string, { action: string }[]> = { "one.test": [], "two.test": [] };
  let away = false;
  remote.mockImplementation(async (_, url, init) => {
    if (away && url.host === "one.test") throw new Error("Connection refused");
    got[url.host]!.push(JSON.parse(String(init!.body)));
    return new Response();
  });
  const secret = newSecret("siem");
  const to = (host: string) => ({ url: `https://${host}/`, secret, header: null });
  const last = async () => (await listAudit(hub, owner, { limit: 1 })).entries[0];
  const actions = (host: string) => got[host]!.map((e) => e.action);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});

  await configureWebhook(hub, owner, to("one.test"));
  away = true;
  await example(organizationId, 2);
  // The same receiver with another secret still gets what it missed.
  await configureWebhook(hub, owner, { ...to("one.test"), secret: newSecret("siem") });
  for (const next of [null, to("two.test")])
    await expect(configureWebhook(hub, owner, next)).rejects.toMatchObject({ kind: "conflict" });
  expect(await readWebhook(hub, owner)).toMatchObject({ url: "https://one.test/" });
  expect(await last()).toMatchObject({ action: "audit.webhook.change" });

  away = false;
  await configureWebhook(hub, owner, to("two.test"));
  expect(actions("one.test")).toEqual([
    "audit.webhook.set",
    "example.action",
    "example.action",
    "audit.webhook.set",
    ...Array(3).fill("audit.webhook.change"),
  ]);
  expect((await last())!.data).toEqual({});
  await deliverAudit(hub);
  expect(actions("two.test")).toEqual(["audit.webhook.set"]);

  await configureWebhook(hub, owner, to("one.test"));
  away = true;
  await example(organizationId, 2);
  await configureWebhook(hub, owner, null, true);
  // It missed that it was set, both of these, and that it goes.
  expect(await last()).toMatchObject({ action: "audit.webhook.remove", data: { undelivered: 4 } });
  errors.mockRestore();
});

test("a person's name goes on request, and the chain still proves the rest", async () => {
  const { userId, email } = await join("Lena", "admin");
  await expect(erasePerson(hub, owner, userId)).rejects.toMatchObject({ kind: "not_found" });
  await changeMember(hub, owner, userId, null);
  expect(await formerMembers(hub, owner)).toMatchObject([{ id: userId, email }]);
  const elsewhere = await addOrganization(hub);
  await expect(erasePerson(hub, elsewhere.owner, userId)).rejects.toMatchObject({
    kind: "not_found",
  });
  await erasePerson(hub, owner, userId);
  expect(await formerMembers(hub, owner)).toEqual([]);
  const entries = JSON.stringify((await listAudit(hub, owner, all)).entries);
  expect(entries).not.toContain("Lena");
  expect(entries).not.toContain(email);
  expect(entries).toContain(userId);
  const [row] = await sql`select name, email from "user" where id = ${userId}`;
  expect(row).toMatchObject({ name: ERASED });
  expect(row!.email).not.toBe(email);
  for (const { broken } of await verifyAudit(hub.db)) expect(broken).toBeNull();
});

test("nobody changes the log through the hub, and whoever goes around it is found out", async () => {
  for (const change of [
    sql`update audit_entry set action = 'other'`,
    sql`update audit_entry set names = '{"actor":"Somebody else"}'`,
    sql`delete from audit_entry`,
    sql`truncate audit_entry cascade`,
    sql`delete from audit_seal`,
  ])
    await expect(change).rejects.toThrow("append-only");
  const before = (await verifyAudit(hub.db)).find((c) => c.organizationId === organizationId)!;
  expect(before).toMatchObject({ broken: null, head: expect.any(String) });
  expect(before.entries).toBeGreaterThan(5);

  const tampering = {
    changed: drizzleSql`update audit_entry set data = '{"i":9}' where id = 3`,
    renamed: drizzleSql`update audit_entry set names = names || '{"actor":"X"}' where id = 3`,
    removed: drizzleSql`delete from audit_seal where entry_id = 3`,
    unsealed: drizzleSql`delete from audit_seal where entry_id > 3`,
  };
  for (const [name, change] of Object.entries(tampering))
    await expect(
      hub.db.transaction(async (tx) => {
        await tx.execute(drizzleSql`set local session_replication_role = replica`);
        await tx.execute(change);
        const found = await verifyAudit(tx);
        expect(
          found.some((c) => c.broken !== null),
          name,
        ).toBe(true);
        throw new Error("undo");
      }),
    ).rejects.toThrow("undo");
});
