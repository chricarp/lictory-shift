import { globalAgent, request, type ClientRequest, type IncomingMessage } from "node:http";
import { globalAgent as secureAgent } from "node:https";
import { WebSocket } from "ws";
import { z } from "zod";
import { NODE_API, tunnelFrames as f, tunnelOpen } from "@lictory/shift-contracts/node-protocol";
import {
  Window,
  frame,
  maxFrame,
  maxQueued,
  maxStreams,
} from "@lictory/shift-contracts/workspaces";
import type { Attempt } from "./attempt.ts";
import type { Engine } from "./engine/engine.ts";

// Pair inside the supervisor. The browser only ever sees the hub's cookie. Cache by
// engine object (not port, which can be reused) and by digest of the workspace grant.
const sessions = new WeakMap<Engine, Map<string, Promise<string>>>();
async function pair(engine: Engine) {
  const { credential } = z.object({ credential: z.string().min(1) }).parse(await engine.pair(60));
  const response = await fetch(engine.address + "/api/auth/browser-session", {
    method: "POST",
    body: JSON.stringify({ credential }),
    headers: { "content-type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  await response.body?.cancel();
  const cookie = response.headers.getSetCookie()[0]?.split(";")[0];
  if (!response.ok || !cookie) throw new Error("Pairing failed");
  return cookie;
}
function session(engine: Engine, browser: string) {
  let cache = sessions.get(engine);
  if (!cache) sessions.set(engine, (cache = new Map()));
  const current = cache.get(browser);
  if (current) return current;
  if (cache.size >= 256) cache.delete(cache.keys().next().value!);
  const issued = pair(engine);
  cache.set(browser, issued);
  issued.catch(() => cache.delete(browser));
  return issued;
}

type Stream = { close: () => void; read: (type: number, data: Buffer) => void };
function connect(
  url: string,
  credential: string,
  find: (id: string) => Attempt | null,
  signal: AbortSignal,
) {
  const address = new URL(NODE_API + "/tunnel", url);
  const socket = new WebSocket(address, {
    // Node's own agent goes through this machine's proxy. Alone, the library would not.
    agent: address.protocol === "https:" ? secureAgent : globalAgent,
    headers: { authorization: "Bearer " + credential },
    perMessageDeflate: false,
    handshakeTimeout: 10000,
    maxPayload: maxFrame + 5,
  });
  const streams = new Map<number, Stream>();
  const stop = () => socket.terminate();
  signal.addEventListener("abort", stop, { once: true });
  let alive = true;
  let disabled = false;
  socket.on("unexpected-response", (_, response) => {
    disabled = response.statusCode === 404;
    response.destroy();
    stop();
  });
  socket.on("pong", () => (alive = true));
  const timer = setInterval(() => {
    if (!alive) return stop();
    alive = false;
    if (socket.readyState === WebSocket.OPEN) socket.ping();
  }, 15000);
  socket.on("error", stop);
  const send = (type: number, id: number, body?: Buffer | string, written?: () => void) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(frame(type, id, body), written);
  };
  socket.on("close", () => {
    clearInterval(timer);
    signal.removeEventListener("abort", stop);
    for (const stream of streams.values()) stream.close();
    if (!signal.aborted) {
      const retry = setTimeout(
        () => {
          signal.removeEventListener("abort", cancel);
          connect(url, credential, find, signal);
        },
        disabled ? 60000 : 1000 + Math.random() * 2000,
      );
      const cancel = () => clearTimeout(retry);
      signal.addEventListener("abort", cancel, { once: true });
    }
  });
  socket.on("message", (data: Buffer) => {
    if (data.length < 5) return stop();
    const id = data.readUInt32BE(1),
      type = data[0]!,
      body = data.subarray(5);
    const stream = streams.get(id);
    try {
      if (type === f.open) {
        if (stream || streams.size >= maxStreams) throw new Error();
        const input = tunnelOpen.parse(JSON.parse(body.toString()));
        const attempt = find(input.attemptId);
        if (
          !attempt?.engine?.address ||
          attempt.workspaceSignal.aborted ||
          !/^\/(?![/\\])/.test(input.path)
        )
          throw new Error();
        open(id, input, attempt, attempt.engine);
      } else stream?.read(type, body);
    } catch {
      stream?.close();
      send(f.reset, id);
    }
  });

  function open(id: number, input: z.infer<typeof tunnelOpen>, attempt: Attempt, engine: Engine) {
    const window = new Window();
    let http: ClientRequest | undefined,
      response: IncomingMessage | undefined,
      ws: WebSocket | undefined;
    const close = () => {
      if (!streams.delete(id)) return;
      attempt.workspaceSignal.removeEventListener("abort", reset);
      http?.destroy();
      response?.destroy();
      ws?.terminate();
    };
    const reset = () => {
      if (streams.has(id)) {
        close();
        send(f.reset, id);
      }
    };
    const ack = (err?: Error | null) => (err ? reset() : send(f.ack, id));
    let queued = 0;
    const flow = () => {
      if (queued || window.full) (ws ?? response)?.pause();
      else (ws ?? response)?.resume();
    };
    const forward = (chunk: Buffer, binary = true) => {
      window.send(chunk.length);
      const type = binary ? f.data : f.text;
      // On a slow tunnel only who fills it waits, until this much of it is gone.
      if (socket.bufferedAmount < maxQueued) send(type, id, chunk);
      else {
        queued++;
        send(type, id, chunk, () => (queued--, flow()));
      }
      flow();
    };
    attempt.workspaceSignal.addEventListener("abort", reset, { once: true });
    streams.set(id, {
      close,
      read(type, body) {
        if (type === f.reset) return close();
        if (type === f.ack) {
          window.ack();
          return flow();
        }
        if (type === f.end) {
          http?.end();
          return;
        }
        if (type !== f.data && type !== f.text) return reset();
        if (ws) ws.send(body, { binary: type === f.data }, ack);
        else if (http) http.write(body, ack);
        else reset();
      },
    });
    session(engine, input.browser)
      .then((cookie) => {
        if (!streams.has(id)) return;
        const headers = { ...Object.fromEntries(input.headers), cookie };
        if (input.websocket) {
          ws = new WebSocket(engine.address.replace(/^http/, "ws") + input.path, {
            headers,
            perMessageDeflate: false,
            maxPayload: maxFrame,
            handshakeTimeout: 15000,
          });
          ws.on("open", () => send(f.head, id, JSON.stringify({ status: 101, headers: [] })));
          ws.on("message", forward);
          ws.on("close", reset).on("error", reset);
        } else {
          http = request(
            engine.address,
            { path: input.path, method: input.method, headers, agent: false },
            (res) => {
              response = res;
              const headers = Object.entries(res.headers).filter(([, v]) => typeof v === "string");
              send(f.head, id, JSON.stringify({ status: res.statusCode, headers }));
              res.on("data", forward).on("error", reset);
              res.on("end", () => {
                send(f.end, id);
                close();
              });
            },
          );
          http.on("error", reset);
          send(f.ready, id);
        }
      })
      .catch(reset);
  }
}

export function startTunnels(
  urls: string[],
  credential: string,
  find: (id: string) => Attempt | null,
) {
  const stop = new AbortController();
  for (const url of new Set(urls)) connect(url, credential, find, stop.signal);
  return () => stop.abort();
}
