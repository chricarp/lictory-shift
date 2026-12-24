import dns from "node:dns";
import { lookup } from "node:dns/promises";
import { Agent as SecureAgent } from "node:https";
import { Agent as PlainAgent } from "node:http";
import { isIP } from "node:net";
import { isMetadata, reach } from "@lictory/shift-contracts/addresses";
import { proxyFor } from "@lictory/shift-contracts/proxy";
import { Agent, ProxyAgent } from "undici";

// The company's proxy, for whatever the hub asks of others: `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`.
// Without one, every caller connects to the address it checked. A proxy looks the name up itself and
// filters by it, so it gets the name. Over HTTPS a second answer of the name server leads nowhere:
// whoever answers has to prove the name.

/** The proxy between this hub and an address, or null. */
export function proxyOf(url: URL): string | null {
  const host = hostOf(url).toLowerCase();
  // This machine itself.
  if (/^(localhost|127\..*|::1)$/.test(host) || host === process.env.SHIFT_LOCALHOST) return null;
  const secure = url.protocol === "https:";
  const port = Number(url.port) || (secure ? 443 : 80);
  return proxyFor({ host, port, secure }, process.env)?.href ?? null;
}

const hostOf = (url: URL) => url.hostname.replace(/^\[|\]$/g, "");
/** What a name means here. A closed network may know no names of the internet: then nothing. */
export const addressesOf = (url: URL): Promise<string[]> =>
  lookup(hostOf(url), { all: true }).then(
    (found) => found.map((a) => a.address),
    () => [],
  );

/** Where a cloud machine gets its own credentials, and what is no host. The hub never asks there. */
export const closed = (address: string): boolean => reach(address) === "never";
/** The same for a URL as it is written, before anybody looks its name up. */
export const closedUrl = (url: URL): boolean =>
  isMetadata(hostOf(url)) || (isIP(hostOf(url)) > 0 && closed(hostOf(url)));

/**
 * Without a proxy: connects to the addresses it checked, at every connection anew, and goes on to the
 * next one of a name when the first does not answer. Never sends a request twice.
 */
export const direct = new Agent({
  connect: {
    autoSelectFamily: true,
    lookup(name, options, callback) {
      dns.lookup(name, { ...options, all: true }, (error, found) => {
        const open = error ? [] : found.filter((a) => !closed(a.address));
        if (!open[0]) callback(error ?? new Error("Closed address"), "", 0);
        else if (options.all) callback(null, open);
        else callback(null, open[0].address, open[0].family);
      });
    },
  },
});

/** What is wrong with the certificate of a server the hub asked, or undefined. */
export const certificateProblem = (error: unknown): string | undefined => {
  const { code, cause } = error as NodeJS.ErrnoException;
  return (
    {
      DEPTH_ZERO_SELF_SIGNED_CERT: "Its certificate is self-signed. Add it to the hub's ca.pem.",
      SELF_SIGNED_CERT_IN_CHAIN:
        "Its certificate comes from a private authority. Add that to the hub's ca.pem.",
      UNABLE_TO_VERIFY_LEAF_SIGNATURE:
        "Its certificate cannot be verified. Add its authority to the hub's ca.pem.",
    }[code ?? ""] ?? (cause ? certificateProblem(cause) : undefined)
  );
};

/** One of each kind for a proxy, kept so that connections are used again. */
const kept = <T>(make: (proxy: string) => T) => {
  const all = new Map<string, T>();
  return (proxy: string) => {
    if (!all.has(proxy)) all.set(proxy, make(proxy));
    return all.get(proxy)!;
  };
};
const options = (proxy: string) => ({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  proxyEnv: { HTTPS_PROXY: proxy, HTTP_PROXY: proxy },
});
export const proxyAgent = {
  "https:": kept((proxy) => new SecureAgent(options(proxy))),
  "http:": kept((proxy) => new PlainAgent(options(proxy))),
  /** For `fetch` of undici. */
  fetch: kept((proxy) => new ProxyAgent(proxy)),
};
