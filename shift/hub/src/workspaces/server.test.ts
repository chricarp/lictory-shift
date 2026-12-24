import { once } from "node:events";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { connect as dial, createServer as listenRaw, type AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { afterEach, expect, test } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { NODE_API, tunnelFrames as f } from "@lictory/shift-contracts/node-protocol";
import { frame, maxFrame, maxPersonStreams } from "@lictory/shift-contracts/workspaces";
import type { Attempt } from "../../../node/src/attempt.ts";
import { startTunnels } from "../../../node/src/tunnel.ts";
import { member, session } from "../db/auth-schema.ts";
import { job as jobs, jobEvent } from "../db/schema.ts";
import { newId, newSecret, type Hub } from "../domain/core.ts";
import { startJob } from "../domain/jobs.ts";
import { claim, started } from "../domain/leases.ts";
import { addMember, addNode, addOrganization, openWorld } from "../test/world.ts";
import { exchange, origin as originOf, ticket } from "./access.ts";
import { workspaceServer } from "./server.ts";

const { hub, auth } = await openWorld({ SHIFT_WORKSPACE_DOMAIN: "localhost" });
const ending: (() => void)[] = [];
afterEach(() => {
  for (const end of ending.splice(0).toReversed()) end();
});
async function listen(server: Server) {
  ending.push(() => {
    server.close();
    server.closeAllConnections();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

/** A running job, someone in its workspace, a real tunnel and an engine that remembers what reached it. */
async function open(over: { hub?: Hub; through?: (port: number) => Promise<number> } = {}) {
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
    expiresAt: new Date(Date.now() + 90_000),
    updatedAt: new Date(),
  });
  const secret = new URL((await ticket(hub, person, sessionId, job.id)).url).hash.slice(1);
  const entry = await exchange(hub, job.id, secret, "ticket", sessionId);
  const cookie = "shift.workspace=" + (await exchange(hub, job.id, entry, "entry"));

  const reached: string[] = [];
  const engine = createServer((req, res) => {
    if (req.url === "/api/auth/browser-session") {
      res.setHeader("set-cookie", "engine=yes; HttpOnly");
      return void res.end();
    }
    reached.push(req.method + " " + req.url);
    if (req.url === "/api/assets/x/page.html") {
      res.setHeader("content-security-policy", "sandbox allow-scripts");
      res.setHeader("content-type", "text/html");
    }
    req.resume();
    req.on("end", () => res.end("ok"));
  });
  const heard: Record<string, unknown>[] = [];
  const engineSockets = new WebSocketServer({ server: engine });
  engineSockets.on("connection", (ws) =>
    ws.on("message", (data) => {
      const message = JSON.parse(String(data));
      heard.push(message);
      if (message.tag === "terminal.clear") return ws.close();
      ws.send(JSON.stringify({ _tag: "Exit", requestId: message.id, exit: { _tag: "Success" } }));
    }),
  );
  const enginePort = await listen(engine);
  const server = workspaceServer(over.hub ?? hub, auth, (_, res) => res.end("console"));
  const port = await listen(server);
  const ended = new AbortController();
  const attempt = {
    engine: {
      address: "http://127.0.0.1:" + enginePort,
      pair: async () => ({ credential: newSecret("sample") }),
    },
    workspaceSignal: ended.signal,
  } as unknown as Attempt;
  const stop = startTunnels(
    ["http://127.0.0.1:" + ((await over.through?.(port)) ?? port)],
    credential,
    {
      attempt: (id) => (id === given.attemptId ? attempt : null),
      signIns: { terminal: () => Promise.reject(new Error()) },
    },
  );
  ending.push(stop);
  const origin = "http://" + job.id + ".localhost";
  const headers = { host: job.id + ".localhost", cookie };
  const call = (method: string, path: string, more: Record<string, string> = {}, body?: Buffer) =>
    new Promise<IncomingMessage>((resolve, reject) =>
      request({ host: "127.0.0.1", port, method, path, headers: { ...headers, ...more } }, resolve)
        .on("error", reject)
        .end(body),
    );
  const socket = async () => {
    const ws = new WebSocket("ws://127.0.0.1:" + port + "/ws", {
      headers: { ...headers, origin },
    });
    ending.push(() => ws.terminate());
    await once(ws, "open");
    return ws;
  };
  await expect.poll(async () => (await call("GET", "/")).resume().statusCode).toBe(200);
  reached.length = 0;
  return { person, job, credential, stop, server, port, origin, reached, heard, call, socket };
}
const rpc = (id: number, tag: string, payload: unknown = {}) =>
  JSON.stringify({ _tag: "Request", id: String(id), tag, payload, headers: [] });

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const logged = async (jobId: string) =>
  (await hub.db.select().from(jobEvent).where(eq(jobEvent.jobId, jobId))).map((e) => e.data);

test("the engine gets one request for each that was allowed", async () => {
  const { call, reached, origin } = await open();
  const second = "POST /api/projects/mutate HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n";
  const smuggled = await call(
    "GET",
    "/first",
    { "content-length": String(second.length) },
    Buffer.from(second),
  );
  expect(smuggled.statusCode).toBe(403);
  for (const [method, path] of [
    ["POST", "/api/projects/mutate"],
    ["POST", "/api/auth/pairing-token"],
    ["POST", "/api/attachments/upload/../../projects/mutate"],
    ["POST", "/api/attachments/upload/%2e%2e/%2e%2e/projects/mutate"],
    ["DELETE", "/"],
    ["GET", "//evil.test/"],
    ["GET", "/\\evil.test/"],
    ["GET", "/mcp/up/x"],
    ["GET", "/%61pi/connect/link-state"],
    ["GET", "http://evil.test/"],
  ])
    expect((await call(method!, path!, { origin })).resume().statusCode, path).toBe(403);
  expect(reached).toEqual([]);
});

test("a person's calls stay inside the job", async () => {
  const { socket, heard, job } = await open();
  const ws = await socket();
  const answers: string[] = [];
  ws.on("message", (data) => {
    const { requestId, exit } = JSON.parse(String(data));
    answers.push(requestId + " " + exit._tag);
  });
  const command = (type: string, more = {}) => ({ type, commandId: type, threadId: "t", ...more });
  ws.send(rpc(1, "orchestration.launchThread", { modelSelection: { model: "dear" } }));
  ws.send(rpc(2, "orchestration.dispatchCommand", command("thread.runtime-mode.set")));
  ws.send(rpc(3, "orchestration.dispatchCommand", command("thread.fork")));
  ws.send(rpc(4, "server.updateSettings"));
  ws.send(rpc(5, "git.runStackedAction"));
  ws.send(rpc(6, "__proto__"));
  ws.send(
    rpc(
      7,
      "orchestration.dispatchCommand",
      command("message.dispatch", {
        messageId: "m",
        text: "Go on",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        modelSelection: { model: "dear" },
        senderThreadId: "someone",
        createdBy: "agent",
      }),
    ),
  );
  // One frame may hold several calls. What is refused must not hide behind what is not.
  ws.send("[" + rpc(8, "server.getConfig") + "," + rpc(9, "projects.mutate") + "]");
  await expect.poll(() => heard.length).toBe(2);
  const { tag, payload } = heard[0] as { tag: string; payload: Record<string, unknown> };
  expect(tag).toBe("orchestration.dispatchCommand");
  expect(payload).toMatchObject({ text: "Go on", createdBy: "user" });
  expect(payload).not.toHaveProperty("modelSelection");
  expect(payload).not.toHaveProperty("senderThreadId");
  expect([heard[1]].flat().map((m) => m!.tag)).toEqual(["server.getConfig"]);
  await expect.poll(() => answers.filter((a) => a.endsWith("Failure")).length).toBe(7);
  expect((await logged(job.id)).filter((d) => d.text === "Go on")).toHaveLength(1);
  // What the hub cannot read, the engine might.
  ws.send("\ufeff" + rpc(10, "projects.mutate"));
  await once(ws, "close");
  expect(heard).toHaveLength(2);
});

test("nothing reaches the engine that is not on record", async () => {
  const { socket, heard, job, person } = await open();
  const ws = await socket();
  ws.send(rpc(1, "terminal.open"));
  ws.send(rpc(2, "terminal.clear"));
  await once(ws, "close");
  expect((await logged(job.id)).filter((d) => d.name === "terminal.open")[0]).toMatchObject({
    by: { id: person.userId },
  });
  const later = await socket();
  heard.length = 0;
  await hub.db.update(member).set({ role: "viewer" }).where(eq(member.userId, person.userId));
  later.send(rpc(3, "projects.writeFile", { relativePath: "a" }));
  await once(later, "close");
  expect(heard).toEqual([]);
});

test("nobody opens the reviewing agent's job", async () => {
  const { person, job } = await open();
  await hub.db.update(jobs).set({ sourceKind: "review" }).where(eq(jobs.id, job.id));
  await expect(ticket(hub, person, "x", job.id)).rejects.toThrow();
});

test("workspaces never share a site with the console", () => {
  const at = (url: string, domain: string) =>
    originOf(
      { ...hub, config: { ...hub.config, SHIFT_URL: url, SHIFT_WORKSPACE_DOMAIN: domain } },
      "job",
    );
  expect(() => at("https://shift.example.com", "jobs.example.com")).toThrow();
  expect(() => at("https://shift.example.com", "shift.example.com")).toThrow();
  expect(() => at("https://example.co.uk", "jobs.example.co.uk")).toThrow();
  expect(at("https://shift.example.co.uk", "jobs.other.co.uk")).toBe(
    "https://job.jobs.other.co.uk",
  );
});

test("an oversized message ends its own connection only", async () => {
  const { socket } = await open();
  const [mine, other] = [await socket(), await socket()];
  mine.on("error", () => {});
  mine.send(Buffer.alloc(maxFrame + 3));
  await once(mine, "close");
  await pause(300);
  expect(other.readyState).toBe(WebSocket.OPEN);
});

test("uploads over a slow line leave the others connected", async () => {
  let slow = false;
  const { call, socket, origin } = await open({
    // Between node and hub: takes 64 KB at a time from the hub when slow.
    through: async (port) => {
      const line = listenRaw((node) => {
        const up = dial(port, "127.0.0.1");
        node.pipe(up);
        up.on("data", (chunk) => {
          node.write(chunk);
          if (!slow) return;
          up.pause();
          setTimeout(() => up.resume(), 10);
        });
        for (const [a, b] of [
          [node, up],
          [up, node],
        ] as const)
          a.on("error", () => {}).on("close", () => b.destroy());
      });
      ending.push(() => line.close());
      line.listen(0, "127.0.0.1");
      await once(line, "listening");
      return (line.address() as AddressInfo).port;
    },
  });
  const other = await socket();
  slow = true;
  const uploads = Array.from({ length: 90 }, () =>
    call("POST", "/api/attachments/upload/x", { origin }, Buffer.alloc(300_000)),
  );
  const done = await Promise.all(uploads);
  expect(done.map((r) => r.resume().statusCode)).toEqual(uploads.map(() => 200));
  expect(other.readyState).toBe(WebSocket.OPEN);
});

test("a hostile node harms only its own streams", async () => {
  const { call, credential, stop, port, socket } = await open();
  stop();
  const node = new WebSocket("ws://127.0.0.1:" + port + NODE_API + "/tunnel", {
    headers: { authorization: "Bearer " + credential },
  });
  ending.push(() => node.terminate());
  await once(node, "open");
  const head = (status: number, headers: unknown = []) => JSON.stringify({ status, headers });
  const replies: ((id: number) => Buffer[])[] = [
    (id) => [frame(f.data, id, "early")],
    (id) => [frame(f.ack, id)],
    (id) => [frame(f.head, id, "not json")],
    (id) => [frame(f.head, id, head(101))],
    (id) => [frame(f.head, id, head(700))],
    (id) => [frame(f.head, id, head(200, [["content-type", "a\r\nset-cookie: x=1"]]))],
    (id) => [frame(f.head, id + 1, head(200)), frame(f.end, id + 1), frame(f.reset, id)],
  ];
  node.on("message", (data: Buffer) => {
    if (data[0] === f.open) for (const b of replies[0]!(data.readUInt32BE(1))) node.send(b);
  });
  for (; replies.length; replies.shift()) {
    const answer = await call("GET", "/");
    expect(answer.resume().statusCode).toBe(502);
    expect(answer.headers["set-cookie"]).toBeUndefined();
  }
  // It ignores credits: the stream ends before the hub holds more than its bound.
  const piece = Buffer.alloc(1024 * 1024);
  replies.push((id) => [
    frame(f.head, id, head(200)),
    ...Array.from({ length: 40 }, () => frame(f.data, id, piece)),
  ]);
  const flooded = await call("GET", "/");
  await pause(500);
  let received = 0;
  flooded.on("data", (chunk: Buffer) => (received += chunk.length));
  await once(flooded, "error");
  expect(received).toBeLessThan(40 * piece.length);
  replies[0] = (id) => [frame(f.head, id, head(200)), frame(f.end, id), frame(f.data, id, "late")];
  expect((await call("GET", "/")).resume().statusCode).toBe(200);
  await expect(socket()).rejects.toThrow();
});

test("one person cannot use up a machine's connections", async () => {
  const { call, credential, stop, port } = await open();
  stop();
  const node = new WebSocket("ws://127.0.0.1:" + port + NODE_API + "/tunnel", {
    headers: { authorization: "Bearer " + credential },
  });
  ending.push(() => node.terminate());
  await once(node, "open");
  let opened = 0;
  node.on("message", (data: Buffer) => (opened += Number(data[0] === f.open)));
  const waiting = Array.from({ length: maxPersonStreams }, () => call("GET", "/"));
  for (const w of waiting) w.catch(() => {});
  await expect.poll(() => opened).toBe(maxPersonStreams);
  expect((await call("GET", "/")).resume().statusCode).toBe(503);
});

test("files the agent wrote keep the engine's sandbox", async () => {
  const { call } = await open();
  const page = await call("GET", "/api/assets/x/page.html");
  const policies = page.resume().headers["content-security-policy"];
  expect(policies).toContain("sandbox allow-scripts");
  expect(policies).toContain("frame-ancestors 'none'");
  expect(policies).toContain("default-src 'self'");
});

test("a database that stops answering ends every workspace", async () => {
  let hangs = false;
  const db = new Proxy(hub.db, {
    get: (target, key) =>
      hangs && key === "select"
        ? () => {
            const never: unknown = new Proxy(() => {}, {
              get: (_, k) => (k === "then" ? () => {} : never),
              apply: () => never,
            });
            return never;
          }
        : Reflect.get(target, key, target),
  });
  const { socket } = await open({ hub: { ...hub, db } });
  const ws = await socket();
  hangs = true;
  const from = performance.now();
  await once(ws, "close");
  expect(performance.now() - from).toBeLessThan(10_000);
});

test("the hub can stop while tunnels and workspaces are open", async () => {
  const { server, socket } = await open();
  await socket();
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
}, 5000);

test("a request with an upgrade nobody offers is answered", async () => {
  const { port } = await open();
  const client = dial(port, "127.0.0.1");
  ending.push(() => client.destroy());
  client.write(
    "GET /healthz HTTP/1.1\r\nHost: shift.test\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n\r\n",
  );
  const [answer] = await Promise.race([once(client, "data"), once(client, "close")]);
  expect(String(answer)).toContain("200 OK");
});
