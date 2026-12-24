import { expect, test } from "vitest";
import { proxyFor } from "./proxy.ts";

const direct = (noProxy: string, host: string, port: number) =>
  proxyFor({ host, port, secure: true }, { HTTPS_PROXY: "proxy.test:3128", NO_PROXY: noProxy }) ===
  null;

test.each([
  ["registry.test:5000", "registry.test", 5000, true],
  ["registry.test:5000", "registry.test", 443, false],
  ["registry.test:5000", "eu.registry.test", 5000, true],
  [".registry.test:5000", "eu.registry.test", 5000, true],
  ["*.registry.test", "eu.registry.test", 443, true],
  ["registry.test", "registry.test", 5000, true],
  ["registry.test", "notregistry.test", 443, false],
  ["Registry.Test", "registry.test", 443, true],
  ["other.test, 10.1.2.3:8443", "10.1.2.3", 8443, true],
  ["10.1.2.3:8443", "10.1.2.3", 443, false],
  ["[fd00::12]:8443", "fd00::12", 8443, true],
  ["[fd00::12]:8443", "[fd00::12]", 443, false],
  ["[fd00::12]", "[fd00::12]", 443, true],
  ["fd00:0:0::12", "fd00::12", 443, true],
  ["*", "anything.test", 443, true],
  ["*:8443", "anything.test", 443, false],
  ["", "anything.test", 443, false],
  [" , ", "anything.test", 443, false],
])("NO_PROXY=%s and %s port %i: direct %s", (noProxy, host, port, expected) => {
  expect(direct(noProxy, host, port)).toBe(expected);
});

test("each kind of address has its own proxy, and lower case wins", () => {
  const env = {
    HTTP_PROXY: "http://plain.test",
    HTTPS_PROXY: "http://a.test",
    https_proxy: "b.test:1",
  };
  const to = (secure: boolean) => proxyFor({ host: "x.test", port: 1, secure }, env)?.href;
  expect(to(true)).toBe("http://b.test:1/");
  expect(to(false)).toBe("http://plain.test/");
  expect(proxyFor({ host: "x.test", port: 1, secure: true }, {})).toBeNull();
});
