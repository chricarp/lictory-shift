import { expect, test } from "vitest";
import { elsewhere } from "./link.ts";

test("a page at an address the hub refuses leads to the same one at its own, with its token", () => {
  const at = { origin: "http://10.0.0.4:4800", pathname: "/setup", search: "" };
  expect(elsewhere("https://shift.test", at, "org.a+b")).toBe(
    "https://shift.test/setup#token=org.a%2Bb",
  );
  expect(elsewhere("https://shift.test", { ...at, pathname: "/" }, null)).toBe(
    "https://shift.test/",
  );
  expect(elsewhere(at.origin, at, "t")).toBeNull();
});
