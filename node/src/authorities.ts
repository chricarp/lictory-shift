import { X509Certificate } from "node:crypto";
import tls from "node:tls";

const print = (pem: string) => new X509Certificate(pem).fingerprint256;

/**
 * Certificates this machine trusts beyond the public ones, such as the authority of a company's own
 * hub or package registry. Jobs trust them too, or the agent could not reach what the node can.
 */
export function ownAuthorities(
  trusted = [...tls.getCACertificates("system"), ...tls.getCACertificates("extra")],
): string {
  const known = new Set(tls.getCACertificates("bundled").map(print));
  const own = new Map(trusted.map((pem) => [print(pem), pem.trim()]));
  return [...own].flatMap(([id, pem]) => (known.has(id) ? [] : [`${pem}\n`])).join("");
}

/** Where the usual tools look for one file with every authority, the public ones included. */
export const trusting = (file: string): Record<string, string> =>
  Object.fromEntries(
    [
      "NODE_EXTRA_CA_CERTS",
      "SSL_CERT_FILE",
      "CURL_CA_BUNDLE",
      "GIT_SSL_CAINFO",
      "REQUESTS_CA_BUNDLE",
      "PIP_CERT",
      "CARGO_HTTP_CAINFO",
    ].map((name) => [name, file]),
  );
