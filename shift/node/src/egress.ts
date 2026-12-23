import { lookup } from "node:dns/promises";
import { request as secureRequest } from "node:https";
import {
  createServer,
  request,
  type IncomingMessage,
  type RequestOptions,
  type Server,
  type ServerResponse,
} from "node:http";
import { connect, isIP, type LookupFunction, type Socket } from "node:net";
import { pipeline, type Duplex } from "node:stream";
import { isMetadata, reach } from "@lictory/shift-contracts/addresses";
import { matchHost } from "@lictory/shift-contracts/network";
import { proxyFor } from "@lictory/shift-contracts/proxy";

export const egressModes = ["public", "allowlist", "open"] as const;
export type EgressMode = (typeof egressModes)[number];
/** Where tools in the sandbox find the way out. */
export const PROXY_PORT = 3128;
/** The hub's name in a sandbox when the hub is on this machine's loopback, which is not the sandbox's. */
export const HUB_ALIAS = "shift-hub.internal";

class Refused extends Error {}

export type EgressRules = {
  /** With `open` only the project's list counts. */
  mode: EgressMode;
  /** Hosts the node allows by name. */
  allow: string[];
  /** The project's own, narrower list. Null: whatever the node allows. */
  project: string[] | null;
  hub: string;
};

type Target = { host: string; port: number };
type Address = { address: string; family: number };
/** The proxy this machine itself needs, from its environment. */
const upstream = (target: Target, secure: boolean) => proxyFor({ ...target, secure }, process.env);
const basic = (proxy: URL) =>
  proxy.username
    ? {
        "proxy-authorization": `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}`,
      }
    : {};
/** Asks a proxy, as `http://` or `https://` in its address says. */
const ask = (proxy: URL, options: RequestOptions) => {
  const secure = proxy.protocol === "https:";
  return (secure ? secureRequest : request)({
    host: proxy.hostname.replace(/^\[|\]$/g, ""),
    port: proxy.port || (secure ? 443 : 80),
    agent: false,
    ...options,
  });
};
const CONNECT_MS = 30_000;
/**
 * Names one job looks up at the same time. Node does it on threads that all jobs and the node itself
 * share, and a name server of the agent's own can keep each busy for half a minute.
 */
const LOOKUPS = 2;

/**
 * One attempt's way to the network: an HTTP proxy in the supervisor. The sandbox has no other, not even
 * for names, so what is refused here is refused. It needs no password: only that sandbox's leash leads here.
 */
export class Egress {
  readonly #rules: EgressRules;
  readonly #hub: Target & { alias: boolean };
  readonly #server: Server;
  readonly #refused: (target: string, why: string) => void;
  readonly #told = new Set<string>();
  readonly #open = new Set<Duplex>();
  readonly #looking = new Map<string, Promise<Address[]>>();
  readonly #queue: (() => void)[] = [];
  #free = LOOKUPS;

  constructor(rules: EgressRules, refused: (target: string, why: string) => void) {
    this.#rules = rules;
    this.#refused = refused;
    const hub = new URL(rules.hub);
    const host = hub.hostname.replace(/^\[|\]$/g, "");
    this.#hub = {
      host,
      port: Number(hub.port || (hub.protocol === "https:" ? 443 : 80)),
      alias:
        hub.protocol === "http:" &&
        (host === "localhost" || (isIP(host) > 0 && ["loopback", "never"].includes(reach(host)))),
    };
    this.#server = createServer((req, res) => void this.#forward(req, res))
      .on("connect", (req, socket, head) => void this.#tunnel(req, socket, head))
      .on("clientError", (_, socket) => socket.destroy());
    // A model may think, and a build may upload, for longer than a web server would wait.
    this.#server.requestTimeout = 0;
    this.#server.timeout = 0;
  }

  /** How the sandbox writes an address of the hub. */
  hubUrl(url: string): string {
    if (!this.#hub.alias) return url;
    const inside = new URL(url);
    inside.hostname = HUB_ALIAS;
    return inside.href.replace(/\/$/, url.endsWith("/") ? "/" : "");
  }

  accept(stream: Duplex): void {
    if (this.#open.size >= 512) return void stream.destroy();
    this.#open.add(stream);
    stream.once("close", () => this.#open.delete(stream));
    this.#server.emit("connection", stream);
  }
  close(): void {
    this.#queue.length = 0;
    for (const stream of this.#open) stream.destroy();
  }

  /** Why this machine may not get an image for the job, or null. Where hosts are named, its registry has to be. */
  refusesImage(image: string): string | null {
    const [first = ""] = image.split("/");
    // As Docker reads it: without a host of its own in front, it is one of Docker Hub.
    const named = image.includes("/") && /[.:]|^localhost$/.test(first) ? first : "docker.io";
    const { hostname: host, port } = new URL(`https://${named}`);
    const at = [host, Number(port || 443)] as const;
    const { mode, allow, project } = this.#rules;
    if (project && !matchHost(project, ...at))
      return `Its registry, ${named}, is not among the project's allowed hosts.`;
    if (mode === "allowlist" && !matchHost(allow, ...at))
      return `Allow its registry, ${named}, on the node with SHIFT_NODE_EGRESS_ALLOW.`;
    return null;
  }

  #isHub({ host, port }: Target) {
    return (
      port === this.#hub.port &&
      (host === this.#hub.host || (this.#hub.alias && host === HUB_ALIAS))
    );
  }
  #refuse(target: Target, why: string): never {
    const name = `${target.host}:${target.port}`;
    if (!this.#told.has(name) && this.#told.size < 100) {
      this.#told.add(name);
      this.#refused(name, why);
    }
    throw new Refused(`Lictory Shift refused ${name}. ${why}`);
  }

  #lookup(host: string): Promise<Address[]> {
    const same = this.#looking.get(host);
    if (same) return same;
    const turn = this.#free
      ? Promise.resolve(void this.#free--)
      : new Promise<void>((resolve) => this.#queue.push(resolve));
    const found = turn
      .then(() => lookup(host, { all: true }))
      .finally(() => {
        this.#looking.delete(host);
        const next = this.#queue.shift();
        if (next) next();
        else this.#free++;
      });
    this.#looking.set(host, found);
    return found;
  }

  /** The hub is where this machine finds it: through its proxy, unless it is on loopback. */
  #upstream(target: Target, secure: boolean): URL | null {
    return this.#hub.alias && this.#isHub(target) ? null : upstream(target, secure);
  }
  /** Where to connect: checked addresses only, so a name cannot mean something else a moment later. */
  async #resolve(target: Target, proxied: boolean): Promise<Address[]> {
    const { host, port } = target;
    const { mode, allow, project } = this.#rules;
    if (this.#isHub(target)) {
      if (proxied) return [];
      const family = isIP(this.#hub.host);
      return family ? [{ address: this.#hub.host, family }] : this.#lookup(this.#hub.host);
    }
    // Before the name is looked up: a lookup alone can carry something out.
    if (project && !matchHost(project, host, port))
      this.#refuse(target, "It is not among the project's allowed hosts.");
    const named = matchHost(allow, host, port);
    if (mode === "allowlist" && !named)
      this.#refuse(target, "Allow it on the node with SHIFT_NODE_EGRESS_ALLOW.");
    const closed = "This address is never reachable from a job.";
    if (isMetadata(host)) this.#refuse(target, closed);
    let found: Address[];
    try {
      found = isIP(host) ? [{ address: host, family: isIP(host) }] : await this.#lookup(host);
    } catch (error) {
      // Behind a company's proxy only that may know the names of the internet.
      if (proxied) return [];
      throw error;
    }
    const allowed = found.filter(({ address }) => {
      const kind = reach(address);
      return kind === "internet" || (kind === "own" && (named === "exact" || mode === "open"));
    });
    if (!allowed.length)
      this.#refuse(
        target,
        found.some(({ address }) => reach(address) === "own")
          ? "It is on a private network. Name it on the node in SHIFT_NODE_EGRESS_ALLOW to allow it."
          : closed,
      );
    return allowed;
  }

  async #dial(target: Target): Promise<Socket> {
    const proxy = this.#upstream(target, true);
    const addresses = await this.#resolve(target, Boolean(proxy));
    if (proxy) return this.#through(proxy, target);
    const socket = connect({
      host: target.host,
      port: target.port,
      allowHalfOpen: true,
      autoSelectFamily: true,
      lookup: pinned(addresses),
    });
    return ready(socket);
  }
  #through(proxy: URL, target: Target): Promise<Socket> {
    const name = `${isIP(target.host) === 6 ? `[${target.host}]` : target.host}:${target.port}`;
    return new Promise((resolve, reject) => {
      ask(proxy, {
        method: "CONNECT",
        path: name,
        headers: { host: name, ...basic(proxy) },
        timeout: CONNECT_MS,
      })
        .once("connect", (res, socket, head) => {
          if (res.statusCode !== 200) {
            socket.destroy();
            return reject(new Error(`This machine's proxy answered ${res.statusCode}.`));
          }
          if (head.length) socket.unshift(head);
          resolve(socket as Socket);
        })
        .once("timeout", function (this: { destroy(e: Error): void }) {
          this.destroy(new Error("This machine's proxy does not answer."));
        })
        .once("error", reject)
        .end();
    });
  }

  async #tunnel(req: IncomingMessage, client: Duplex, head: Buffer) {
    client.on("error", () => {});
    const target = parse(`http://${req.url}`, req.url!.match(/:(\d+)$/)?.[1]);
    try {
      if (!target) throw new Error("Not an address.");
      const server = await this.#dial(target);
      if (client.destroyed) return void server.destroy();
      client.write("HTTP/1.1 200 Connection established\r\n\r\n");
      if (head.length) server.write(head);
      pipeline(client, server, client, () => {});
    } catch (error) {
      const said = `${(error as Error).message}\n`;
      client.end(
        `HTTP/1.1 ${error instanceof Refused ? "403 Forbidden" : "502 Bad Gateway"}\r\ncontent-type: text/plain\r\ncontent-length: ${Buffer.byteLength(said)}\r\nconnection: close\r\n\r\n${said}`,
      );
    }
  }

  async #forward(req: IncomingMessage, res: ServerResponse) {
    const fail = (error: Error) => {
      if (res.headersSent) return void res.destroy();
      res
        .writeHead(error instanceof Refused ? 403 : 502, { "content-type": "text/plain" })
        .end(`${error.message}\n`);
    };
    try {
      const url = URL.canParse(req.url!) ? new URL(req.url!) : null;
      const target = url && url.protocol === "http:" && parse(url.href, url.port || "80");
      if (!target) throw new Error("Send a whole http:// address, or CONNECT.");
      const hub = this.#isHub(target);
      const proxy = this.#upstream(target, false);
      const addresses = await this.#resolve(target, Boolean(proxy));
      const headers = { ...req.headers };
      const named = String(headers.connection ?? "").split(",");
      for (const name of [
        ...named,
        "connection",
        "proxy-connection",
        "proxy-authorization",
        "keep-alive",
        "te",
        "trailer",
        "upgrade",
      ])
        delete headers[name.trim().toLowerCase()];
      headers.host = hub ? new URL(this.#rules.hub).host : url.host;
      const asked = { method: req.method!, headers: { ...headers, ...(proxy && basic(proxy)) } };
      const out = proxy
        ? ask(proxy, { ...asked, path: url.href })
        : request({
            ...asked,
            host: target.host,
            port: target.port,
            path: url.pathname + url.search,
            lookup: pinned(addresses),
            agent: false,
          });
      out.setTimeout(CONNECT_MS, () => {
        if (out.socket?.connecting) out.destroy(new Error("No answer."));
      });
      out.once("error", fail);
      out.once("response", (answer) => {
        res.writeHead(
          answer.statusCode!,
          answer.rawHeaders.length ? withoutHops(answer.rawHeaders) : [],
        );
        res.flushHeaders();
        pipeline(answer, res, () => {});
      });
      res.once("close", () => out.destroy());
      req.pipe(out);
    } catch (error) {
      fail(error as Error);
    }
  }
}

function parse(url: string, port: string | undefined): Target | null {
  if (!port || !URL.canParse(url)) return null;
  // The parser turns 0x7f.1, 2130706433 and the like into the address they mean.
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return host && Number(port) > 0 && Number(port) < 65536 ? { host, port: Number(port) } : null;
}
/** Answers a connection's own lookup with what was checked. */
const pinned =
  (addresses: Address[]): LookupFunction =>
  (_, options, done) =>
    options.all ? done(null, addresses) : done(null, addresses[0]!.address, addresses[0]!.family);
function withoutHops(raw: string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < raw.length; i += 2)
    if (!/^(connection|keep-alive|proxy-connection|transfer-encoding|upgrade)$/i.test(raw[i]!))
      kept.push(raw[i]!, raw[i + 1]!);
  return kept;
}
function ready(socket: Socket): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => socket.destroy(new Error("No answer.")), CONNECT_MS);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.off("error", reject);
      // Whoever uses it sees it close.
      socket.on("error", () => {});
      resolve(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}
