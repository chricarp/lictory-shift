import { expect, test } from "vitest";
import type { Config } from "../config.ts";
import { allowedAddress, destination } from "./network.ts";

test("private destinations need permission and metadata remains forbidden", () => {
  for (const address of [
    "169.254.169.254",
    "::ffff:169.254.169.254",
    "fe80::1",
    "fd00:ec2::254",
    "127.0.0.1",
    "::1",
    "100.100.100.200",
    "168.63.129.16",
  ])
    expect(allowedAddress(address, true)).toBe(false);
  for (const address of ["10.1.1.1", "::ffff:192.168.3.4", "fd01::12"]) {
    expect(allowedAddress(address, false)).toBe(false);
    expect(allowedAddress(address, true)).toBe(true);
  }
  expect(allowedAddress("1.1.1.1", false)).toBe(true);
});

test("the private host exception is exact and cannot admit local metadata", async () => {
  const config = { SHIFT_IDENTITY_PRIVATE_HOSTS: "10.2.3.4,169.254.169.254" } as Config;
  const allowed = await destination(config, new URL("https://10.2.3.4/"));
  expect(allowed.address).toBe("10.2.3.4");
  for (const url of [
    "https://10.2.3.40/",
    "https://169.254.169.254/",
    "https://[::ffff:169.254.169.254]/",
    "http://10.2.3.4/",
  ])
    await expect(destination(config, new URL(url))).rejects.toMatchObject({ kind: "invalid" });
});
