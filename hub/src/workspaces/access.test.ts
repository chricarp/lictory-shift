import { createServer, get, type Server, type IncomingMessage } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { startTunnels } from "../../../node/src/tunnel.ts";
import type { Attempt } from "../../../node/src/attempt.ts";
import { workspaceServer } from "./server.ts";
import { eq, sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { Window, windowBytes } from "@lictory/shift-contracts/workspaces";
import { session, member } from "../db/auth-schema.ts";
import { attempt, auditEntry } from "../db/schema.ts";
import { newId, newSecret } from "../domain/core.ts";
import { startJob, cancelJob, messagesAfter } from "../domain/jobs.ts";
import { gate } from "./events.ts";
import { readJob } from "../domain/views.ts";
import { claim, started, readInputs, finished } from "../domain/leases.ts";
import { addMember, addOrganization, addNode, openWorld } from "../test/world.ts";
import { authorize, exchange, ticket } from "./access.ts";

const { hub, auth } = await openWorld({ SHIFT_WORKSPACE_DOMAIN: "localhost" });
async function setup() {
  const { owner, poolId, project, organizationId } = await addOrganization(hub);
  const person = await addMember(hub, organizationId, "member");
  const { node, credential } = await addNode(hub, owner, poolId);
  const { job } = await startJob(hub, owner, { projectId: project.id, title: "Fix", task: "Fix" });
  const given = (await claim(hub, node))!;
  await started(hub, node, given.attemptId, {
    leaseToken: given.leaseToken,
    baseSha: "0".repeat(40),
  });
  const sessionId = newId("sess");
  await hub.db.insert(session).values({
    id: sessionId,
    token: newSecret("test"),
    userId: person.userId,
    expiresAt: new Date(Date.now() + 90000),
    updatedAt: new Date(),
  });
  const link = await ticket(hub, person, sessionId, job.id);
  const secret = new URL(link.url).hash.slice(1);
  const enter = () => exchange(hub, job.id, secret, "ticket", sessionId);
  return { person, owner, job, sessionId, secret, enter, given, credential, node };
}
test("a ticket belongs to a single login, job and redemption, even on racing hubs", async () => {
  const { job, secret, enter, sessionId } = await setup();
  await expect(exchange(hub, job.id, secret, "ticket", "someone else")).rejects.toMatchObject({
    kind: "unauthenticated",
  });
  await expect(exchange(hub, "other", secret, "ticket", sessionId)).rejects.toMatchObject({
    kind: "unauthenticated",
  });
  const raced = await Promise.allSettled([enter(), enter()]);
  const winners = raced.filter((r) => r.status === "fulfilled");
  expect(winners).toHaveLength(1);
  const entry = winners[0]!.value;
  const cookie = await exchange(hub, job.id, entry, "entry");
  await expect(exchange(hub, job.id, entry, "entry")).rejects.toMatchObject({
    kind: "unauthenticated",
  });
  expect((await authorize(hub, job.id, cookie)).binding.sessionId).toBe(sessionId);
  const audit = await hub.db
    .select()
    .from(auditEntry)
    .where(eq(auditEntry.action, "workspace.opened"));
  expect(audit.filter((a) => a.target.id === job.id)).toHaveLength(1);
});
test("no access by role, other tenant, token or disabled instance", async () => {
  const { job, person, owner, sessionId } = await setup();
  const viewer = await addMember(hub, person.organizationId, "viewer");
  const other = await addOrganization(hub);
  await expect(ticket(hub, viewer, sessionId, job.id)).rejects.toMatchObject({ kind: "forbidden" });
  await expect(ticket(hub, other.owner, sessionId, job.id)).rejects.toMatchObject({
    kind: "not_found",
  });
  await expect(
    ticket(
      hub,
      { ...owner, token: { id: "fake", scopes: ["jobs:write"], projectIds: null } },
      sessionId,
      job.id,
    ),
  ).rejects.toMatchObject({ kind: "unauthenticated" });
  await expect(
    ticket(
      { ...hub, config: { ...hub.config, SHIFT_WORKSPACE_DOMAIN: undefined } },
      person,
      sessionId,
      job.id,
    ),
  ).rejects.toMatchObject({ kind: "unavailable" });
});
test.each(["session", "member", "role", "lease", "attempt"])(
  "losing %s invalidates an open grant",
  async (loss) => {
    const { job, person, sessionId, enter, given, owner } = await setup();
    const cookie = await exchange(hub, job.id, await enter(), "entry");
    await authorize(hub, job.id, cookie);
    if (loss === "session") await hub.db.delete(session).where(eq(session.id, sessionId));
    if (loss === "member") await hub.db.delete(member).where(eq(member.userId, person.userId));
    if (loss === "role")
      await hub.db.update(member).set({ role: "viewer" }).where(eq(member.userId, person.userId));
    if (loss === "lease")
      await hub.db
        .update(attempt)
        .set({ leaseExpiresAt: sql`now()` })
        .where(eq(attempt.id, given.attemptId));
    if (loss === "attempt") await cancelJob(hub, owner, job.id);
    await expect(authorize(hub, job.id, cookie)).rejects.toThrow();
  },
);
test("a blocked stream does not take another's credits", () => {
  const slow = new Window(),
    fast = new Window();
  slow.send(windowBytes);
  for (let i = 0; i < 100; i++) {
    fast.send(50);
    expect(fast.full).toBe(false);
    fast.ack();
  }
  expect(slow.full).toBe(true);
  slow.ack();
  expect(slow.full).toBe(false);
  expect(() => slow.ack()).toThrow();
});

test("two API replicas reach the same attempt, isolate headers and make progress past a stalled download", async () => {
  const { job, given, credential, enter } = await setup();
  const cookie = await exchange(hub, job.id, await enter(), "entry");
  const listen = async (s: Server) => {
    s.listen(0, "127.0.0.1");
    await once(s, "listening");
    return "http://127.0.0.1:" + (s.address() as AddressInfo).port;
  };
  let issued = 0;
  const engineCookie = newSecret("engine");
  const engine = createServer((req, res) => {
    if (req.url === "/api/auth/browser-session") {
      issued++;
      req.resume();
      res.setHeader("Set-Cookie", "local=" + engineCookie + "; HttpOnly");
      res.end();
      return;
    }
    if (req.url === "/long") {
      const chunk = Buffer.alloc(64 * 1024);
      const fill = () => {
        while (!res.destroyed && res.write(chunk)) {}
      };
      res.on("drain", fill);
      fill();
      return;
    }
    res.writeHead(200, {
      "content-type": "application/json",
      "set-cookie": "console=bad",
      "access-control-allow-origin": "*",
      connection: "content-disposition",
      "content-disposition": "attachment",
      "x-user": "someone",
    });
    res.end(
      JSON.stringify({
        paired: req.headers.cookie === "local=" + engineCookie,
        spoofed:
          req.headers.authorization || req.headers["x-user"] || req.headers["x-forwarded-for"],
      }),
    );
  });
  const address = await listen(engine);
  const replicas = [1, 2].map(() =>
    workspaceServer(hub, auth, () => {
      throw new Error("Reached the console");
    }),
  );
  const urls = await Promise.all(replicas.map(listen));
  const attempt = {
    engine: { address, pair: async () => ({ credential: newSecret("sample") }) },
    workspaceSignal: new AbortController().signal,
  } as unknown as Attempt;
  const stop = startTunnels(urls, credential, {
    attempt: (id) => (id === given.attemptId ? attempt : null),
    signIns: { terminal: () => Promise.reject(new Error()) },
  });
  const read = (index: number, path = "/", origin?: string) =>
    new Promise<IncomingMessage>((resolve, reject) => {
      get(
        urls[index]! + path,
        {
          headers: {
            host: job.id + ".localhost",
            cookie: "shift.workspace=" + cookie + "; extra=test",
            authorization: "Bearer test",
            "x-user": "fake",
            "x-forwarded-for": "192.0.2.1",
            ...(origin && { origin }),
          },
        },
        resolve,
      ).on("error", reject);
    });
  try {
    for (const index of [0, 1]) {
      for (let tries = 0; ; tries++) {
        const res = await read(index);
        if (res.statusCode === 503 && tries < 100) {
          res.resume();
          await new Promise((r) => setTimeout(r, 25));
          continue;
        }
        expect(res.statusCode).toBe(200);
        expect(res.headers["set-cookie"]).toBeUndefined();
        expect(res.headers["content-disposition"]).toBeUndefined();
        expect(res.headers["access-control-allow-origin"]).toBeUndefined();
        expect(res.headers["x-user"]).toBeUndefined();
        let data = "";
        for await (const part of res) data += part;
        expect(JSON.parse(data)).toEqual({ paired: true });
        break;
      }
    }
    expect(issued).toBe(1);
    const forbidden = await read(0, "/", "http://other.localhost");
    expect(forbidden.statusCode).toBe(403);
    forbidden.resume();
    const slow = await read(0, "/long");
    const fast = await read(0);
    expect(fast.statusCode).toBe(200);
    fast.resume();
    slow.destroy();
  } finally {
    stop();
    for (const s of [...replicas, engine]) {
      s.close();
      s.closeAllConnections();
    }
  }
});

test("a retried workspace message is kept once and never fed back to the same engine", async () => {
  const { job, given, node, person, enter } = await setup();
  const view = await readJob(hub, person, job.id);
  expect(view.actions).toContain("openWorkspace");
  expect(view.steps).not.toContain("finish");
  const cookie = await exchange(hub, job.id, await enter(), "entry");
  const reached: string[] = [];
  const calls = gate(hub, await authorize(hub, job.id, cookie), {
    engine: (data) => reached.push(JSON.parse(data.toString()).payload.commandId),
    browser: () => {},
    busy: () => {},
    fail: () => reached.push("failed"),
  });
  const send = (id: number, commandId: string) =>
    calls.sent(
      Buffer.from(
        JSON.stringify({
          _tag: "Request",
          id,
          tag: "orchestration.dispatchCommand",
          payload: {
            type: "message.dispatch",
            commandId,
            threadId: "thread",
            messageId: "message" + id,
            text: "Check this.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          },
        }),
      ),
      false,
    );
  const answer = (requestId: number, result: string) =>
    calls.received(
      Buffer.from(JSON.stringify({ _tag: "Exit", requestId, exit: { _tag: result } })),
    );
  const kept = async () => (await messagesAfter(hub.db, job, 0)).length;
  send(1, "unanswered");
  send(2, "rejected");
  send(3, "accepted");
  send(4, "accepted");
  await expect.poll(() => reached).toEqual(["unanswered", "rejected", "accepted", "accepted"]);
  expect(await kept()).toBe(3);
  answer(2, "Failure");
  answer(3, "Success");
  await expect.poll(kept).toBe(2);
  expect((await readInputs(hub, node, given.attemptId, given.leaseToken, 0)).inputs).toEqual([]);
  await finished(hub, node, given.attemptId, {
    leaseToken: given.leaseToken,
    outcome: "completed",
    lastSeq: 0,
    error: null,
    summary: null,
    pushed: null,
    usage: null,
  });
  expect((await readJob(hub, person, job.id)).state).toBe("completed");
  expect(await messagesAfter(hub.db, job, 0)).toHaveLength(2);
});
