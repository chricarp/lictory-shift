/** Which proxy a machine's environment names for an address: `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`. */

/** One spelling of a host, so that `[0:0::1]` and `::1` are the same. */
const plain = (host: string) =>
  (
    URL.parse(`http://${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}`)
      ?.hostname ?? host
  ).replace(/^\[|\]$/g, "");

/** `*`, `host`, `.host`, `*.host`, `::1` or `[::1]`, each but the bare IPv6 one also with `:port`. */
function matches(entry: string, host: string, port: number): boolean {
  const [, bracketed, name, only] = /^(?:\[(.+)\]|([^:]+))(?::(\d+))?$/.exec(entry) ?? [];
  if (only && Number(only) !== port) return false;
  const wanted = bracketed ?? name ?? entry;
  if (wanted === "*") return true;
  const base = plain(wanted.replace(/^\*?\./, ""));
  return host === base || host.endsWith(`.${base}`);
}

export function proxyFor(
  { host, port, secure }: { host: string; port: number; secure: boolean },
  environment: Record<string, string | undefined>,
): URL | null {
  const env = (name: string) => environment[name.toLowerCase()] || environment[name];
  const target = plain(host.toLowerCase());
  const direct = (env("NO_PROXY") ?? "").toLowerCase().split(",");
  if (direct.some((entry) => entry.trim() && matches(entry.trim(), target, port))) return null;
  const found = env(secure ? "HTTPS_PROXY" : "HTTP_PROXY");
  return found ? new URL(found.includes("://") ? found : `http://${found}`) : null;
}
