import { expect, test } from "vitest";
import { fullNameFrom, webAddress } from "./form.ts";

test("the SSH address a code host offers becomes the one Shift can ask", () => {
  for (const [given, asked] of [
    ["git@github.com:acme/pay.git", "https://github.com/acme/pay.git"],
    ["ssh://git@git.acme.test:2222/team/sub/pay.git", "https://git.acme.test/team/sub/pay.git"],
    ["ssh://git@git.acme.test/acme/pay", "https://git.acme.test/acme/pay"],
    [" https://github.com/acme/pay ", "https://github.com/acme/pay"],
    // Still being typed.
    ["git@github.com:", "git@github.com:"],
  ] as const)
    expect(webAddress(given)).toBe(asked);
  expect(fullNameFrom(webAddress("git@github.com:acme/pay.git"))).toBe("acme/pay");
});
