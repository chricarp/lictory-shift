import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";
import { checkServerIdentity } from "node:tls";
import ip from "ipaddr.js";
import type { Config } from "../config.ts";
import { ShiftError } from "../domain/core.ts";

const blocked = () =>
  new ShiftError("invalid", "Use a permitted HTTPS address. Check the hub's private host list.");

export function allowedAddress(address: string, privateHost: boolean) {
  const value = ip.process(address);
  const range = value.range();
  if (["168.63.129.16", "fd00:ec2::254"].includes(value.toString())) return false;
  return range === "unicast" || (privateHost && (range === "private" || range === "uniqueLocal"));
}

export async function destination(config: Config, url: URL) {
  if (url.protocol !== "https:" || url.username || url.password || url.hash) throw blocked();
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const permitted =
    config.SHIFT_IDENTITY_PRIVATE_HOSTS?.toLowerCase()
      .split(",")
      .map((s) => s.trim())
      .includes(host) ?? false;
  const addresses = await lookup(host, { all: true }).catch(() => {
    throw blocked();
  });
  if (!addresses.length || !addresses.every((a) => allowedAddress(a.address, permitted)))
    throw blocked();
  return { host, address: addresses[0]!.address };
}

// Connect to the checked address, retaining the original TLS identity. Never follow a redirect,
// including for discovery and key requests supplied by an OIDC issuer.
// Fails unless the answer is a success; `any` hands every answer back.
export async function guardedFetch(config: Config, url: URL, init: RequestInit = {}, any = false) {
  const signal = AbortSignal.timeout(10_000);
  const { host, address } = await destination(config, url);
  const headers = new Headers(init.headers);
  headers.set("host", url.host);
  const body = init.body instanceof Uint8Array ? init.body : init.body?.toString();
  if (body) headers.set("content-length", String(Buffer.byteLength(body)));
  return new Promise<Response>((resolve, reject) => {
    const req = request(
      {
        method: init.method ?? "GET",
        hostname: address,
        port: url.port || 443,
        path: url.pathname + url.search,
        headers: Object.fromEntries(headers),
        agent: false,
        signal,
        servername: isIP(host) ? "" : host,
        checkServerIdentity: (_, cert) => checkServerIdentity(host, cert),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let length = 0;
        res.on("error", reject);
        res.on("data", (chunk: Buffer) => {
          length += chunk.length;
          if (length > 1024 * 1024) res.destroy(new Error("Response exceeds one megabyte."));
          else chunks.push(chunk);
        });
        res.on("end", () => {
          const status = res.statusCode ?? 500;
          if (status < 200 || status > 599 || (!any && status >= 300))
            return reject(new Error(`The endpoint returned HTTP ${status}.`));
          resolve(
            new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks), {
              status,
              headers: { "content-type": res.headers["content-type"] ?? "" },
            }),
          );
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}
