import { pipeline } from "node:stream";
import { createGunzip } from "node:zlib";
import { lookup } from "node:dns";
import http, { type IncomingMessage, type RequestOptions } from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { reach } from "@lictory/shift-contracts/addresses";
import { ShiftError } from "../domain/core.ts";
import { addressesOf, closed, closedUrl, proxyAgent, proxyOf } from "../outbound.ts";

// Requests to addresses people typed. A self-hosted model normally has a private address, so an
// administrator may use one. Nobody may reach link-local or metadata addresses, where a cloud machine
// hands out its own credentials. The address that was checked is the one connected to: there is no
// second lookup, and redirects are never followed.

const CLOSED =
  "This address belongs to the machine's own network services. Use the model server's address.";
export function addressProblem(address: string, publicOnly: boolean): string | null {
  if (closed(address)) return CLOSED;
  if (publicOnly && reach(address) !== "internet")
    return "Your own connection can only use a public address. Ask an administrator to connect an internal model server.";
  return null;
}
const hostOf = (url: URL) => url.hostname.replace(/^\[|\]$/g, "");

/** What is wrong with an address before anything is sent to it, or null. */
export function urlProblem(value: string, publicOnly: boolean): string | null {
  const url = URL.parse(value);
  if (!url || !["http:", "https:"].includes(url.protocol))
    return "Use an address that starts with https:// or http://.";
  if (url.username || url.password || url.search || url.hash)
    return "Leave credentials, ? and # out of the address.";
  if (closedUrl(url)) return CLOSED;
  return isIP(hostOf(url)) ? addressProblem(hostOf(url), publicOnly) : null;
}

const checkedLookup =
  (publicOnly: boolean): LookupFunction =>
  (host, options, callback) => {
    lookup(host, { ...options, all: true }, (error, found) => {
      if (error) return callback(error, "", 0);
      const allowed = found.filter((a) => addressProblem(a.address, publicOnly) === null);
      const [first] = allowed;
      if (!first)
        return callback(
          new ShiftError("invalid", addressProblem(found[0]!.address, publicOnly)!),
          "",
          0,
        );
      if (options.all) callback(null, allowed);
      else callback(null, first.address, first.family);
    });
  };
const agents = [false, true].map((publicOnly) => {
  const options = { keepAlive: true, keepAliveMsecs: 30_000, lookup: checkedLookup(publicOnly) };
  return { http: new http.Agent(options), https: new https.Agent(options) };
});

/** Behind a proxy the hub does not connect itself, so what it knows of the name is checked before. */
async function checkProxied(url: URL, publicOnly: boolean) {
  const addresses = await addressesOf(url);
  const problem = addresses.map((a) => addressProblem(a, publicOnly)).find(Boolean);
  if (problem) throw new ShiftError("invalid", problem);
  if (publicOnly && (url.protocol !== "https:" || !addresses.length))
    throw new ShiftError(
      "invalid",
      "The hub cannot tell whether this address is public. Ask an administrator to connect it.",
    );
}

export const upstreamTimes = {
  connectMs: 15_000,
  /** Leave room for thinking, but end silence before the coding tool gives up. */
  silenceMs: 3 * 60_000,
};

export type Target = {
  url: string;
  headers: Record<string, string>;
  /** For a person's own connection. */
  publicOnly: boolean;
};
/** `sent`: the whole request left, so the provider may have worked, and charged, for it. */
export class UpstreamError extends Error {
  readonly sent: boolean;
  constructor(message: string, sent: boolean) {
    super(message);
    this.sent = sent;
  }
}

/** Sends one request and resolves with the response's head. The body is read by the caller at its own pace. */
export async function send(
  target: Target,
  request: { method: "GET" | "POST"; body?: Uint8Array; headers?: Record<string, string> },
  signal: AbortSignal,
  onSilence?: () => void,
): Promise<IncomingMessage> {
  const url = new URL(target.url);
  // A literal address is never looked up, so it is checked here.
  const problem = isIP(hostOf(url))
    ? addressProblem(hostOf(url), target.publicOnly)
    : closedUrl(url)
      ? CLOSED
      : null;
  if (problem) throw new ShiftError("invalid", problem);
  const { request: open } = url.protocol === "https:" ? https : http;
  const proxy = proxyOf(url);
  if (proxy) await checkProxied(url, target.publicOnly);
  const agent = proxy
    ? proxyAgent[url.protocol as "https:" | "http:"](proxy)
    : agents[Number(target.publicOnly)]![url.protocol === "https:" ? "https" : "http"];
  const options: RequestOptions = {
    method: request.method,
    agent,
    signal,
    headers: {
      ...request.headers,
      ...target.headers,
      "accept-encoding": "identity",
      ...(request.body && { "content-length": request.body.byteLength }),
    },
  };
  const once = () =>
    new Promise<IncomingMessage>((resolve, reject) => {
      const outgoing = open(url, options, resolve);
      let sent = false;
      let connecting: NodeJS.Timeout | undefined;
      outgoing.on("finish", () => (sent = true));
      outgoing.on("socket", (socket) => {
        if (!socket.connecting) return;
        connecting = setTimeout(
          () => outgoing.destroy(new Error("It did not accept a connection in time.")),
          upstreamTimes.connectMs,
        );
        socket.once(url.protocol === "https:" ? "secureConnect" : "connect", () =>
          clearTimeout(connecting),
        );
      });
      outgoing.setTimeout(upstreamTimes.silenceMs, () => {
        onSilence?.();
        outgoing.destroy(new Error("It stopped answering."));
      });
      outgoing.on("error", (error: NodeJS.ErrnoException) => {
        clearTimeout(connecting);
        if (error instanceof ShiftError) return reject(error);
        // A reset after sending a POST can also mean the provider lost a billable response.
        const stale =
          (request.method === "GET" || !sent) &&
          outgoing.reusedSocket &&
          error.code === "ECONNRESET" &&
          !signal.aborted;
        reject(stale ? new StaleConnection() : new UpstreamError(readable(error), sent));
      });
      outgoing.end(request.body);
    });
  for (let attempt = 0; ; attempt++)
    try {
      return await once();
    } catch (error) {
      if (!(error instanceof StaleConnection)) throw error;
      if (attempt >= 3) throw new UpstreamError("It closed the connection.", true);
    }
}
class StaleConnection extends Error {}

const readable = (error: NodeJS.ErrnoException) =>
  ({
    ECONNREFUSED: "Nothing listens at its address.",
    ENOTFOUND: "Its host name does not exist.",
    EAI_AGAIN: "Its host name could not be looked up.",
    ECONNRESET: "It closed the connection.",
    EHOSTUNREACH: "Its host cannot be reached.",
    ENETUNREACH: "Its network cannot be reached.",
    ETIMEDOUT: "It did not accept a connection in time.",
    DEPTH_ZERO_SELF_SIGNED_CERT: "Its certificate is self-signed. Add it to the hub's ca.pem.",
    SELF_SIGNED_CERT_IN_CHAIN:
      "Its certificate comes from a private authority. Add that to the hub's ca.pem.",
    UNABLE_TO_VERIFY_LEAF_SIGNATURE:
      "Its certificate cannot be verified. Add its authority to the hub's ca.pem.",
  })[error.code ?? ""] ?? error.message;

/** Some providers gzip even with Accept-Encoding: identity. Decode before inspecting or forwarding. */
export function decoded(response: IncomingMessage) {
  if (response.headers["content-encoding"]?.toLowerCase() !== "gzip") return response;
  delete response.headers["content-encoding"];
  return pipeline(response, createGunzip(), () => {}); // The iterator receives any stream error.
}

/** Reads a body that should be small, and stops at `limit` bytes. */
export async function readSmall(response: IncomingMessage, limit: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  try {
    for await (const part of decoded(response) as AsyncIterable<Buffer>) {
      parts.push(part);
      size += part.length;
      if (size >= limit) break;
    }
  } catch {
    // What arrived before it broke off is still worth showing.
  }
  response.destroy();
  return Buffer.concat(parts).subarray(0, limit);
}
