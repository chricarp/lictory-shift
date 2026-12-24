import { expect, test } from "vitest";
import { hostProblem } from "./hosts.ts";

test("hosts are checked by the hub's own rule, and the problem names the line", () => {
  expect(hostProblem("Example.com\n\n  *.example.com:8443 \nregistries")).toBeNull();
  expect(hostProblem("")).toBeNull();
  expect(hostProblem("example.com\nhttps://example.com/x")).toContain("https://example.com/x");
});
