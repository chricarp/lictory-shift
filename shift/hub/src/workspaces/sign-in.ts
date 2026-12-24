import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { WebSocket, WebSocketServer } from "ws";
import {
  SIGN_IN_MINUTES,
  type SignInResult,
  type signInOpen,
} from "@lictory/shift-contracts/sign-ins";
import { tunnelFrames as f } from "@lictory/shift-contracts/node-protocol";
import { Window, frame, maxStreams, windowBytes } from "@lictory/shift-contracts/workspaces";
import type { z } from "zod";
import type { Auth } from "../auth/auth.ts";
import { principalOf } from "../auth/principal.ts";
import { logError, ShiftError, type Hub } from "../domain/core.ts";
import { openTerminal, requireTerminal } from "../domain/machine-sign-ins.ts";
import type { Tunnel } from "./server.ts";

// A person's terminal to a coding tool's own sign-in on a machine. What goes through it can be worth
// an account: codes one way, links the other. The hub only carries the bytes. It never looks into
// them, keeps none and says nothing about them, also not when something fails.

/** More than anybody types or pastes there at once. */
const MAX_TYPED = 16 * 1024;
const LOOK_AGAIN_MS = 5000;

const address = /^\/api\/v1\/sign-ins\/([a-z0-9]+)\/([a-z0-9]+)\/terminal$/;
export function terminalAt(url: string) {
  const [, connectionId, nodeId] = address.exec(url) ?? [];
  return connectionId && nodeId ? { connectionId, nodeId } : null;
}

export async function carrySignIn(
  hub: Hub,
  auth: Auth,
  tunnels: Map<string, Tunnel>,
  sockets: WebSocketServer,
  req: IncomingMessage,
  { socket: raw, head }: { socket: Duplex; head: Buffer },
  { connectionId, nodeId }: NonNullable<ReturnType<typeof terminalAt>>,
) {
  // The caller made sure that our own page asks. A browser sends no other header here that counts.
  const headers = new Headers({ cookie: req.headers.cookie ?? "" });
  const who = () => principalOf(hub, auth, headers, "GET");
  const person = await who();
  const ws = await new Promise<WebSocket>((resolve) =>
    sockets.handleUpgrade(req, raw, head, resolve),
  );
  // Nothing typed is lost while the machine is being asked.
  ws.pause();
  ws.on("error", () => ws.terminate());
  const say = (problem: string) => {
    if (ws.readyState !== ws.OPEN) return;
    ws.send(JSON.stringify({ account: null, problem } satisfies SignInResult));
    ws.close();
    ws.resume();
  };
  const plan = await openTerminal(hub, person, connectionId, nodeId).catch((error: unknown) => {
    if (error instanceof ShiftError) return void say(error.message);
    logError(error, { task: "sign-in terminal" });
    ws.terminate();
  });
  if (!plan || ws.readyState !== ws.OPEN) return;
  const tunnel = tunnels.get(nodeId);
  if (
    !tunnel ||
    tunnel.organizationId !== person.organizationId ||
    tunnel.streams.size >= maxStreams
  )
    return say("This machine is not connected. Try again when it is online.");
  const { streams, socket } = tunnel;
  do tunnel.next = (tunnel.next + 1) >>> 0;
  while (streams.has(tunnel.next));
  const id = tunnel.next;
  const send = (type: number, body?: Buffer | string) => {
    if (streams.has(id) && socket.readyState === socket.OPEN) socket.send(frame(type, id, body));
  };
  const typed = new Window();
  let unread = 0;
  /** `problem`: what the person reads when the machine did not say how it ended. */
  const end = (problem: string | null, tell = true) => {
    if (!streams.has(id)) return;
    if (tell) send(f.reset);
    streams.delete(id);
    clearInterval(looking);
    clearTimeout(limit);
    if (problem) say(problem);
    else ws.close();
  };
  const looking = setInterval(() => {
    who()
      .then((now) => requireTerminal(hub.db, now, connectionId, nodeId))
      .catch(() => end("You can no longer sign in here."));
  }, LOOK_AGAIN_MS);
  const limit = setTimeout(
    () => end(`This took longer than ${SIGN_IN_MINUTES} minutes. Start again.`),
    SIGN_IN_MINUTES * 60_000,
  );
  streams.set(id, {
    reset: () => end("The connection to this machine broke. Start again."),
    read(type, body) {
      if (type === f.ack) {
        typed.ack();
        if (!typed.full) ws.resume();
        return;
      }
      if (type === f.reset) return end("The machine ended this. Start again.", false);
      if (type === f.end) return end(null, false);
      if (type !== f.data && type !== f.text) throw new Error();
      unread += body.length;
      if (unread > windowBytes * 2) return end("Start again.");
      ws.send(body, { binary: type === f.data }, () => {
        unread -= body.length;
        send(f.ack);
      });
    },
  });
  ws.on("close", () => end(null));
  ws.on("message", (data: Buffer) => {
    if (data.length > MAX_TYPED) return end("That is too long to paste here.");
    typed.send(data.length);
    send(f.data, data);
    if (typed.full) ws.pause();
  });
  const open: z.input<typeof signInOpen> = { connectionId, tool: plan.tool as "claude" };
  send(f.signIn, JSON.stringify(open));
  ws.resume();
}
