import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
  type RequestListener,
} from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { NODE_API, tunnelFrames as f, tunnelHead } from "@lictory/shift-contracts/node-protocol";
import {
  Window,
  frame,
  maxFrame,
  maxPersonStreams,
  maxQueued,
  maxStreams,
  windowBytes,
  type HeadersList,
} from "@lictory/shift-contracts/workspaces";
import type { Auth } from "../auth/auth.ts";
import { hash, type Hub } from "../domain/core.ts";
import { nodeByCredential } from "../domain/fleet.ts";
import { authorize, exchange, origin } from "./access.ts";
import { gate } from "./events.ts";
import { mayRequest, pass } from "./policy.ts";
import { carrySignIn, terminalAt } from "./sign-in.ts";

const blocked = "Open this workspace again from the job.";
const offline = "The engine is not connected. Wait a moment and reload.";
const crowded = "Too much is open here. Close other tabs of this workspace and reload.";
/** One message from a browser. Files go up over HTTP, in pieces. */
const maxMessage = 2 * 1024 * 1024;
const maxSockets = 32;
/** What one node may send ahead of its browsers before more than a window each is too much. */
const maxAhead = maxFrame * 8;
/** How long a browser may read nothing of what waits for it. */
const maxStall = 60_000;
const security = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), display-capture=(), geolocation=(), microphone=()",
  // The page may be the agent's. It loads nothing from elsewhere, or a person's browser would carry
  // out what the node's network rules keep in.
  "content-security-policy":
    "default-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; connect-src 'self' blob: data:; form-action 'self'; worker-src 'self' blob:",
};
function reject(res: ServerResponse, status = 403, message = blocked) {
  if (res.headersSent) res.destroy();
  else res.writeHead(status, security).end(message);
}
async function secret(req: IncomingMessage) {
  let text = "";
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 200) throw new Error();
  }
  return new URLSearchParams(text).get("secret") ?? "";
}
function page(res: ServerResponse, script: string, destination: string) {
  res
    .writeHead(200, {
      ...security,
      "referrer-policy": "origin",
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; script-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action ${destination}`,
    })
    .end(
      `<!doctype html><title>Lictory Shift</title><p>Opening workspace…</p><form method="post"><input type="hidden" name="secret"></form><script>const form=document.forms[0];${script}</script>`,
    );
}

type Upgrade = { socket: Duplex; head: Buffer };
type Stream = { read: (type: number, data: Buffer) => void; reset: () => void };
export type Tunnel = {
  socket: WebSocket;
  streams: Map<number, Stream>;
  organizationId: string;
  people: Map<string, { streams: number; sockets: number }>;
  next: number;
  ahead: number;
};

export function workspaceServer(hub: Hub, auth: Auth, listener: RequestListener) {
  const consoleUrl = new URL(hub.config.SHIFT_URL);
  const secure = consoleUrl.protocol === "https:";
  const name = secure ? "__Host-shift.workspace" : "shift.workspace";
  const tunnels = new Map<string, Tunnel>();
  const checks = new Map<string, ReturnType<typeof authorize>>();
  const upgraded = new Set<Duplex>();
  const options = { noServer: true, perMessageDeflate: false, clientTracking: false } as const;
  const nodes = new WebSocketServer({ ...options, maxPayload: maxFrame + 5 });
  const browsers = new WebSocketServer({ ...options, maxPayload: maxMessage });

  /** All that one cookie opens shares one look at the database, at most a second old. */
  function check(job: string, grant: string): ReturnType<typeof authorize> {
    const key = job + ":" + hash(grant);
    const known = checks.get(key);
    if (known) return known;
    const access = authorize(hub, job, grant);
    checks.set(key, access);
    setTimeout(() => checks.delete(key), 1000).unref();
    return access;
  }
  function workspace(req: IncomingMessage) {
    const host = req.headers.host?.toLowerCase();
    if (!host || host === consoleUrl.host || !hub.config.SHIFT_WORKSPACE_DOMAIN) return null;
    const id = host.split(".")[0]!;
    if (!/^job[a-z0-9]{20}$/.test(id) || new URL(origin(hub, id)).host !== host) throw new Error();
    return id;
  }

  async function request(req: IncomingMessage, res: ServerResponse) {
    const url = req.url!;
    if (
      ["/readyz", "/healthz", "/api/v1/instance"].includes(url) &&
      req.headers.host?.startsWith("127.0.0.1:")
    )
      return listener(req, res);
    const job = workspace(req);
    if (!job) {
      const open = /^\/_shift\/open\/(job[a-z0-9]{20})$/.exec(url);
      if (!open) return listener(req, res);
      const dest = origin(hub, open[1]!);
      if (req.method === "GET")
        return page(
          res,
          `form.elements.secret.value=location.hash.slice(1);history.replaceState(null,"",location.pathname);form.submit()`,
          consoleUrl.origin,
        );
      if (req.method !== "POST" || req.headers.origin !== consoleUrl.origin) return reject(res);
      const current = await auth.api.getSession({
        headers: new Headers({ cookie: req.headers.cookie ?? "" }),
      });
      if (!current) return reject(res);
      const entry = await exchange(hub, open[1]!, await secret(req), "ticket", current.session.id);
      return page(
        res,
        `form.action="${dest}/_shift/enter";form.elements.secret.value="${entry}";form.submit()`,
        dest,
      );
    }
    if (url === "/_shift/open" && req.method === "GET") {
      // Redirect preserves the fragment without disclosing it to either HTTP server.
      res
        .writeHead(302, { ...security, location: consoleUrl.origin + "/_shift/open/" + job })
        .end();
      return;
    }
    if (
      url === "/_shift/enter" &&
      req.method === "POST" &&
      req.headers.origin === consoleUrl.origin
    ) {
      const value = await exchange(hub, job, await secret(req), "entry");
      res.setHeader(
        "Set-Cookie",
        name + "=" + value + "; HttpOnly; SameSite=Strict; Path=/" + (secure ? "; Secure" : ""),
      );
      return page(res, 'location.replace("/")', "'self'");
    }
    return proxy(req, job, res);
  }
  const server = createServer(
    // Any other upgrade is only an offer, which HTTP lets us ignore.
    { shouldUpgradeCallback: (req) => req.headers.upgrade?.toLowerCase() === "websocket" },
    (req, res) => {
      request(req, res).catch(() => reject(res));
    },
  );
  // Node forgets a connection once it is upgraded, and then waits for its end to close.
  const closeAll = server.closeAllConnections.bind(server);
  server.closeAllConnections = () => {
    closeAll();
    for (const socket of upgraded) socket.destroy();
  };
  server.on("upgrade", (req, socket, head) => {
    upgraded.add(socket);
    socket.once("close", () => upgraded.delete(socket));
    socket.on("error", () => socket.destroy());
    upgrade(req, { socket, head }).catch(() => socket.destroy());
  });
  async function upgrade(req: IncomingMessage, u: Upgrade) {
    const { socket, head } = u;
    if (req.url === NODE_API + "/tunnel" && !req.headers.origin) {
      const credential = req.headers.authorization?.match(/^Bearer (shiftnode_\S+)$/)?.[1];
      if (!credential) return socket.destroy();
      const node = await nodeByCredential(hub, credential);
      nodes.handleUpgrade(req, socket, head, (ws) => {
        const streams = new Map<number, Stream>();
        tunnels.get(node.id)?.socket.terminate();
        const { organizationId } = node;
        const people: Tunnel["people"] = new Map();
        tunnels.set(node.id, { streams, socket: ws, organizationId, people, next: 0, ahead: 0 });
        let alive = true;
        ws.on("pong", () => (alive = true));
        const timer = setInterval(() => {
          if (!alive) return ws.terminate();
          alive = false;
          ws.ping();
          nodeByCredential(hub, credential).catch(() => ws.terminate());
        }, 15000);
        ws.on("error", () => ws.terminate());
        ws.on("close", () => {
          clearInterval(timer);
          if (tunnels.get(node.id)?.socket === ws) tunnels.delete(node.id);
          for (const stream of streams.values()) stream.reset();
        });
        ws.on("message", (data: Buffer) => {
          if (data.length < 5) return ws.terminate();
          const stream = streams.get(data.readUInt32BE(1));
          try {
            stream?.read(data[0]!, data.subarray(5));
          } catch {
            stream?.reset();
          }
        });
      });
      return;
    }
    const job = workspace(req);
    const terminal = job ? null : terminalAt(req.url!);
    if (terminal && req.headers.origin === consoleUrl.origin)
      return carrySignIn(hub, auth, tunnels, browsers, req, u, terminal);
    if (!job || req.headers.origin !== origin(hub, job)) return socket.destroy();
    await proxy(req, job, undefined, u);
  }

  async function proxy(req: IncomingMessage, job: string, res?: ServerResponse, u?: Upgrade) {
    const path = req.url!;
    const method = req.method!;
    const reading = method === "GET" || method === "HEAD";
    if (
      !mayRequest(method, path, !!u) ||
      req.headers["service-worker"] ||
      (req.headers.origin && req.headers.origin !== origin(hub, job)) ||
      (!reading && !req.headers.origin) ||
      // The engine would read a body that no header announces as the next request.
      (reading && (req.headers["transfer-encoding"] || Number(req.headers["content-length"]))) ||
      (req.headers["sec-fetch-site"] &&
        !["none", "same-origin"].includes(req.headers["sec-fetch-site"]))
    )
      throw new Error();
    const grant = req.headers.cookie
      ?.split(/;\s*/)
      .find((c) => c.startsWith(name + "="))
      ?.slice(name.length + 1);
    if (!grant) throw new Error();
    const access = await check(job, grant);
    if (res?.destroyed || u?.socket.destroyed) return;
    const refuse = (why: string) => (res ? reject(res, 503, why) : u!.socket.destroy());
    const tunnel = tunnels.get(access.nodeId);
    if (!tunnel || tunnel.organizationId !== access.person.organizationId) return refuse(offline);
    const { streams, socket, people } = tunnel;
    const { userId } = access.binding;
    const theirs = people.get(userId) ?? { streams: 0, sockets: 0 };
    if (
      streams.size >= maxStreams ||
      theirs.streams >= maxPersonStreams ||
      (u && theirs.sockets >= maxSockets)
    )
      return refuse(crowded);
    do tunnel.next = (tunnel.next + 1) >>> 0;
    while (streams.has(tunnel.next));
    const id = tunnel.next;
    const window = new Window();
    let ws: WebSocket | undefined;
    let ready = false;
    let recording = false;
    let queued = 0;
    const flow = () => {
      if (!ws && !ready) return;
      if (recording || queued || window.full) (ws ?? req).pause();
      else (ws ?? req).resume();
    };
    const send = (type: number, body?: Buffer | string) => {
      if (streams.has(id) && socket.readyState === socket.OPEN) socket.send(frame(type, id, body));
    };
    const forward = (chunk: Buffer, binary = true) => {
      if (!streams.has(id)) return;
      window.send(chunk.length);
      const data = frame(binary ? f.data : f.text, id, chunk);
      if (socket.bufferedAmount < maxQueued) socket.send(data);
      else {
        // The tunnel is slow. Only who fills it waits, until this much of it is gone.
        queued++;
        socket.send(data, () => (queued--, flow()));
      }
      flow();
    };
    let outstanding = 0;
    let writes = 0;
    let moved = 0;
    people.set(userId, theirs);
    theirs.streams++;
    if (u) theirs.sockets++;
    const close = () => {
      if (!streams.delete(id)) return;
      clearInterval(timer);
      clearTimeout(deadline);
      clearTimeout(wait);
      tunnel.ahead -= outstanding;
      if (u) theirs.sockets--;
      if (!--theirs.streams) people.delete(userId);
    };
    const reset = () => {
      if (!streams.has(id)) return;
      send(f.reset);
      close();
      if (res && !res.destroyed) reject(res, 502, offline);
      u?.socket.destroy();
    };
    const acknowledged = (size: number) => (err?: Error | null) => {
      if (!streams.has(id)) return;
      outstanding -= size;
      tunnel.ahead -= size;
      moved = performance.now();
      writes--;
      if (err) reset();
      else send(f.ack);
    };
    let checking = false;
    const timer = setInterval(() => {
      if (outstanding && performance.now() - moved > maxStall) return reset();
      if (checking) return;
      checking = true;
      check(job, grant).then(() => {
        checking = false;
        if (streams.has(id)) deadline.refresh();
      }, reset);
    }, 2000);
    const deadline = setTimeout(reset, 6000);
    const wait = setTimeout(reset, 45000);
    const calls = gate(hub, access, {
      engine: forward,
      browser: (text) => (ws!.bufferedAmount > maxMessage ? reset() : ws!.send(text)),
      busy: (busy) => ((recording = busy), flow()),
      fail: reset,
    });
    res?.on("close", reset);
    u?.socket.once("close", reset);
    streams.set(id, {
      reset,
      read(type, body) {
        if (type === f.ack) {
          window.ack();
          return flow();
        }
        if (type === f.ready && res && !ready) {
          ready = true;
          req
            .on("data", forward)
            .on("end", () => send(f.end))
            .on("error", reset);
          return;
        }
        if (type === f.head) {
          clearTimeout(wait);
          const { status, headers } = tunnelHead.parse(JSON.parse(body.toString()));
          if (u && status === 101 && !ws) {
            browsers.handleUpgrade(req, u.socket, u.head, (client) => {
              ws = client;
              ws.on("message", (data: Buffer, binary) => {
                try {
                  calls.sent(data, binary);
                } catch {
                  reset();
                }
              })
                .on("error", reset)
                .on("close", reset);
            });
          } else if (res && status >= 200 && status < 600) {
            // The engine sandboxes files the agent wrote. Another policy can only take more away.
            const own = headers.find(([k]) => k.toLowerCase() === "content-security-policy")?.[1];
            if (own) res.appendHeader("content-security-policy", own);
            for (const [k, v] of [...pass(headers, "out"), ...Object.entries(security)])
              res.appendHeader(k, v);
            res.writeHead(status);
          } else reset();
          return;
        }
        if (type === f.end && res?.headersSent && !res.writableEnded) return void res.end(close);
        if ((type !== f.data && type !== f.text) || res?.writableEnded) return reset();
        if (!outstanding) moved = performance.now();
        outstanding += body.length;
        tunnel.ahead += body.length;
        // Bounds hold even if a node ignores its credits.
        if (
          outstanding > maxFrame * 2 ||
          (tunnel.ahead > maxAhead && outstanding > windowBytes * 2) ||
          ++writes > 256
        )
          return reset();
        const ack = acknowledged(body.length);
        if (ws) {
          calls.received(body);
          ws.send(body, { binary: type === f.data }, ack);
        } else if (res?.headersSent) res.write(body, ack);
        else reset();
      },
    });
    const headers = pass(
      Object.entries(req.headers).filter(([, v]) => typeof v === "string") as HeadersList,
      "in",
    );
    send(
      f.open,
      JSON.stringify({
        browser: hash(grant),
        attemptId: access.attemptId,
        method,
        path,
        headers,
        websocket: !!u,
      }),
    );
  }
  return server;
}
