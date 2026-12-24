import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { getRequestListener } from "@hono/node-server";
import { NODE_API, tunnelFrames as f } from "@lictory/shift-contracts/node-protocol";
import { signInPath, type SignInResult } from "@lictory/shift-contracts/sign-ins";
import { frame } from "@lictory/shift-contracts/workspaces";
import { eq } from "drizzle-orm";
import { afterEach, expect, test, vi } from "vitest";
import { WebSocket } from "ws";
import { member } from "../db/auth-schema.ts";
import { modelConnection } from "../db/schema.ts";
import { newSecret } from "../domain/core.ts";
import { createConnection } from "../domain/models.ts";
import { acceptInvitation, invite } from "../domain/organizations.ts";
import { loadPerson } from "../domain/access.ts";
import { addNode, addOrganization, openWorld } from "../test/world.ts";
import { readConfig } from "../../../node/src/config.ts";
import { processHost } from "../../../node/src/sandbox/process.ts";
import { SignIns } from "../../../node/src/sign-ins.ts";
import { folder } from "../../../node/src/test/host.ts";
import { vendors } from "../../../node/src/test/vendors.ts";
import { startTunnels } from "../../../node/src/tunnel.ts";
import { workspaceServer } from "./server.ts";

// Without live workspaces: signing in needs none.
const { hub, auth, app, sql } = await openWorld();
const console_ = new URL(hub.config.SHIFT_URL);
const server = workspaceServer(hub, auth, getRequestListener(app.fetch));
server.listen(0, "127.0.0.1");
await once(server, "listening");
const { port } = server.address() as AddressInfo;
const ending: (() => void)[] = [];
afterEach(() => ending.splice(0).forEach((end) => end()));

let people = 0;
async function person(org: Awaited<ReturnType<typeof addOrganization>>, role: "member" | "admin") {
  const email = `p${++people}@example.test`;
  const password = newSecret("test");
  const { link } = await invite(hub, org.owner, { email, role });
  const token = link.slice(link.indexOf("#") + 1).replace(/^.*=/, "");
  await acceptInvitation(hub, { email, name: "Mika", password, token });
  const login = await app.request("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin: console_.origin },
    body: JSON.stringify({ email, password }),
  });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const { user } = (await login.json()) as { user: { id: string } };
  return { cookie, userId: user.id, by: (await loadPerson(hub.db, org.organizationId, user.id))! };
}
/** A machine that answers a sign-in as the test says. */
async function machine(org: Awaited<ReturnType<typeof addOrganization>>) {
  const { node, credential } = await addNode(hub, org.owner, org.poolId);
  const socket = new WebSocket(`ws://127.0.0.1:${port}${NODE_API}/tunnel`, {
    headers: { authorization: `Bearer ${credential}` },
  });
  ending.push(() => socket.terminate());
  await once(socket, "open");
  const seen: { type: number; id: number; body: string }[] = [];
  socket.on("message", (data: Buffer) =>
    seen.push({ type: data[0]!, id: data.readUInt32BE(1), body: data.subarray(5).toString() }),
  );
  const next = async (type: number) => {
    await expect.poll(() => seen.some((s) => s.type === type)).toBe(true);
    return seen.splice(
      seen.findIndex((s) => s.type === type),
      1,
    )[0]!;
  };
  const say = (type: number, id: number, body = "") => socket.send(frame(type, id, body));
  return { node, socket, seen, next, say };
}
function dial(cookie: string, path: string, origin = console_.origin) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
    headers: { host: console_.host, cookie, origin },
  });
  ending.push(() => ws.terminate());
  const heard: { data: string; binary: boolean }[] = [];
  ws.on("message", (data, binary) => heard.push({ data: String(data), binary }));
  ws.on("error", () => {});
  const result = async () => {
    await expect.poll(() => heard.some((h) => !h.binary)).toBe(true);
    return JSON.parse(heard.find((h) => !h.binary)!.data) as SignInResult;
  };
  return { ws, heard, result };
}
const connect = (by: Parameters<typeof createConnection>[1]) =>
  createConnection(hub, by, {
    name: "Mika's plan",
    provider: "plan",
    credentialKind: "person",
    codingTool: "claude",
  });

test("the hub carries a sign-in both ways, and nothing of it is stored or logged", async () => {
  const org = await addOrganization(hub);
  const mika = await person(org, "member");
  const at = await machine(org);
  const id = await connect(mika.by);
  const said: string[] = [];
  const stop = [process.stdout, process.stderr].map((stream) =>
    vi.spyOn(stream, "write").mockImplementation((chunk) => (said.push(String(chunk)), true)),
  );
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation((...all) => void said.push(all.join(" "))),
  );
  const [printed, typed] = ["PRINTED-7f3a91-link", "TYPED-5c20de-code"];
  const page = dial(mika.cookie, signInPath(id, at.node.id));
  const opened = await at.next(f.signIn);
  expect(JSON.parse(opened.body)).toEqual({ connectionId: id, tool: "claude" });
  at.say(f.data, opened.id, printed);
  await expect.poll(() => page.heard).toEqual([{ data: printed, binary: true }]);
  page.ws.send(typed);
  expect((await at.next(f.data)).body).toBe(typed);
  // Not even when it breaks in the middle.
  at.say(f.head, opened.id, printed);
  expect((await page.result()).problem).toBeTruthy();
  await at.next(f.reset);
  for (const spy of [...stop, ...spies]) spy.mockRestore();

  const tables = await sql<{ name: string }[]>`
    select quote_ident(table_name) as name from information_schema.tables where table_schema = 'public'`;
  expect(tables.length).toBeGreaterThan(40);
  for (const { name } of tables) {
    const found = await sql.unsafe(
      `select 1 from ${name} t where t::text like '%7f3a91%' or t::text like '%5c20de%'`,
    );
    expect(found, name).toHaveLength(0);
  }
  expect(said.join("\n")).not.toMatch(/7f3a91|5c20de/);
});

test("only the owner's own session, from our own page, opens a terminal", async () => {
  const org = await addOrganization(hub);
  const [mika, other] = [await person(org, "member"), await person(org, "admin")];
  const at = await machine(org);
  const id = await connect(mika.by);
  const path = signInPath(id, at.node.id);
  expect((await dial(other.cookie, path).result()).problem).toBeTruthy();
  for (const page of [
    dial(mika.cookie, path, "https://evil.example.test"),
    dial("", path),
    dial(mika.cookie, path + "/x"),
  ])
    await expect.poll(() => page.ws.readyState).toBe(WebSocket.CLOSED);
  const foreign = await machine(await addOrganization(hub));
  expect((await dial(mika.cookie, signInPath(id, foreign.node.id)).result()).problem).toBeTruthy();
  expect([...at.seen, ...foreign.seen]).toEqual([]);
});

test("who loses the right to it loses the open terminal, and the machine ends the program", async () => {
  const org = await addOrganization(hub);
  const at = await machine(org);
  const ends: ((who: Awaited<ReturnType<typeof person>>, id: string) => Promise<unknown>)[] = [
    (who) => hub.db.delete(member).where(eq(member.userId, who.userId)),
    (_, id) =>
      hub.db.update(modelConnection).set({ enabled: false }).where(eq(modelConnection.id, id)),
  ];
  await Promise.all(
    ends.map(async (lose) => {
      const who = await person(org, "member");
      const id = await createConnection(hub, who.by, {
        name: `Plan ${who.userId}`,
        provider: "plan",
        credentialKind: "person",
        codingTool: "claude",
      });
      const page = dial(who.cookie, signInPath(id, at.node.id));
      await expect.poll(() => at.seen.some((s) => s.body.includes(id))).toBe(true);
      const stream = at.seen.find((s) => s.body.includes(id))!.id;
      await lose(who, id);
      await expect
        .poll(() => at.seen.some((s) => s.type === f.reset && s.id === stream), { timeout: 12_000 })
        .toBe(true);
      expect((await page.result()).problem).toBeTruthy();
    }),
  );
}, 20_000);

test("closing the page ends the program, and a machine that goes away says so", async () => {
  const org = await addOrganization(hub);
  const mika = await person(org, "member");
  const at = await machine(org);
  const id = await connect(mika.by);
  const path = signInPath(id, at.node.id);
  const first = dial(mika.cookie, path);
  await at.next(f.signIn);
  first.ws.close();
  await at.next(f.reset);
  const second = dial(mika.cookie, path);
  await at.next(f.signIn);
  at.socket.terminate();
  expect((await second.result()).problem).toBeTruthy();
  const third = dial(mika.cookie, path);
  expect((await third.result()).problem).toBeTruthy();
});

test("a person signs in through the whole of it, to a program that asks for a code", async () => {
  const org = await addOrganization(hub);
  const mika = await person(org, "member");
  const { node, credential } = await addNode(hub, org.owner, org.poolId);
  const id = await connect(mika.by);
  const dir = folder();
  vendors(dir);
  const url = `http://127.0.0.1:${port}`;
  const signIns = new SignIns({
    dir: `${dir}/sign-ins`,
    config: readConfig({ SHIFT_URL: url, SHIFT_NODE_DIR: dir }),
    host: processHost({ dir: `${dir}/attempts`, nodeId: node.id, engine: "none" }),
    agent: () => null,
  });
  ending.push(startTunnels([url], credential, { attempt: () => null, signIns }));
  let page = dial(mika.cookie, signInPath(id, node.id));
  // The tunnel may still be on its way.
  await vi.waitFor(
    () => {
      if (page.ws.readyState === WebSocket.CLOSED)
        page = dial(mika.cookie, signInPath(id, node.id));
      expect(page.heard.map((h) => h.data).join("")).toMatch(/https:\/\/claude\.ai.*prompted > $/s);
    },
    { timeout: 10_000, interval: 200 },
  );
  page.ws.send("code-mika\r");
  expect(await page.result()).toEqual({ account: "mika@example.test", problem: null });
  await expect.poll(() => page.ws.readyState).toBe(WebSocket.CLOSED);
  expect(signIns.report).toMatchObject([{ connectionId: id, state: "signed_in" }]);
});
