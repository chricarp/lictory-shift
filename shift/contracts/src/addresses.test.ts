import { syncBuiltinESMExports } from "node:module";
import os, { networkInterfaces } from "node:os";
import { expect, test, vi } from "vitest";
import { reach } from "./addresses.ts";

test.each([
  ["1.1.1.1", "internet"],
  ["2606:4700::1111", "internet"],
  ["::ffff:1.1.1.1", "internet"],
  ["64:ff9b::101:101", "internet"],
  ["10.0.0.1", "own"],
  ["172.31.255.255", "own"],
  ["192.168.1.1", "own"],
  ["100.64.0.1", "own"],
  ["fd12:3456::1", "own"],
  ["::ffff:10.0.0.1", "own"],
  ["::ffff:0a00:1", "own"],
  ["64:ff9b::a00:1", "own"],
  ["127.0.0.1", "loopback"],
  ["0.0.0.0", "never"],
  ["::1", "loopback"],
  ["::", "never"],
  ["::ffff:127.0.0.1", "loopback"],
  ["64:ff9b:1::a9fe:a9fe", "never"],
  ["192.0.0.192", "never"],
  ["::127.0.0.1", "never"],
  ["169.254.169.254", "never"],
  ["::ffff:a9fe:a9fe", "never"],
  ["fe80::1", "never"],
  ["fd00:ec2::254", "never"],
  ["fd20:ce::254", "never"],
  ["fd00:42::42", "never"],
  ["fd00:c1::a9fe:a9fe", "never"],
  ["100.100.100.200", "never"],
  ["168.63.129.16", "never"],
  ["224.0.0.1", "never"],
  ["255.255.255.255", "never"],
  ["2002:7f00:1::", "never"],
  ["not an address", "never"],
])("%s: %s", (address, kind) => expect(reach(address)).toBe(kind));

test("this machine's own public address is not the internet", () => {
  const mine = Object.values(networkInterfaces())
    .flat()
    .filter((a) => a && !a.internal);
  for (const { address } of mine as { address: string }[])
    expect(reach(address)).not.toBe("internet");
  // Nor is what is on the same wire: other machines of the company.
  const spy = vi.spyOn(os, "networkInterfaces").mockReturnValue({
    eth0: [
      { family: "IPv4", address: "198.20.1.5", cidr: "198.20.1.5/24" },
      { family: "IPv6", address: "2a01:4f8::5", cidr: "2a01:4f8::5/64" },
    ] as os.NetworkInterfaceInfo[],
  });
  syncBuiltinESMExports();
  expect(["198.20.1.9", "2a01:4f8::9"].map(reach)).toEqual(["own", "own"]);
  expect(["198.20.2.9", "2a01:4f8:1::9"].map(reach)).toEqual(["internet", "internet"]);
  spy.mockRestore();
  syncBuiltinESMExports();
});
