import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";

// What an address belongs to, for every request the hub or a machine makes to an address that somebody
// else gave: people, a repository, an agent, a name server. For Node only.

const list = (...ranges: string[]) => {
  const found = new BlockList();
  for (const range of ranges) {
    const [address, bits] = range.split("/") as [string, string];
    found.addSubnet(address, Number(bits), isIP(address) === 6 ? "ipv6" : "ipv4");
  }
  return found;
};
const internet6 = list("2000::/3");
const loopback = list("127.0.0.0/8", "::1/128");
const own = list("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "fc00::/7");
/** Link-local with the clouds' metadata, and what is no host at all. */
const never = list(
  "0.0.0.0/8",
  "169.254.0.0/16",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3",
  // Metadata of Azure, Alibaba and AWS, outside the usual ranges.
  "168.63.129.16/32",
  "100.100.100.200/32",
  "fd00:ec2::/32",
  // Oracle, Scaleway and Google.
  "fd00:c1::/32",
  "fd00:42::/32",
  "fd20:ce::/32",
  // They carry an IPv4 address of anyone's choice.
  "2001::/32",
  "2002::/16",
  "2001:db8::/32",
);

/** The IPv4 address in one of IPv6's ways to write it, or the address as it is. */
function plain(address: string): string {
  const v6 = isIP(address) === 6 && new URL(`http://[${address}]`).hostname.slice(1, -1);
  if (!v6) return address;
  const tail = v6.match(/^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!tail) return v6;
  const [a, b] = [Number.parseInt(tail[1]!, 16), Number.parseInt(tail[2]!, 16)];
  return [a >> 8, a & 255, b >> 8, b & 255].join(".");
}

/**
 * `own`: somebody's own network, or on the same wire as this machine. `loopback`: this machine itself.
 * `never`: nobody has a reason to go there.
 */
export type Reach = "internet" | "own" | "loopback" | "never";
export function reach(address: string): Reach {
  const value = plain(address);
  const family = isIP(value) === 6 ? "ipv6" : "ipv4";
  if (!isIP(value) || never.check(value, family)) return "never";
  if (loopback.check(value, family)) return "loopback";
  if (own.check(value, family)) return "own";
  if (family === "ipv6" && !internet6.check(value, family)) return "never";
  // This machine's own services and its neighbours, which a firewall may show to nobody else.
  for (const local of Object.values(networkInterfaces()).flat()) {
    if (!local?.cidr || (local.family === "IPv6" ? "ipv6" : "ipv4") !== family) continue;
    const near = new BlockList();
    near.addSubnet(local.address, Number(local.cidr.split("/")[1]), family);
    if (near.check(value, family)) return "own";
  }
  return "internet";
}
/** Names that mean metadata wherever somebody can look them up, such as a proxy. */
export const isMetadata = (host: string) =>
  /^(?:metadata|metadata\.google\.internal|instance-data(?:\.ec2\.internal)?)\.?$/i.test(host);
