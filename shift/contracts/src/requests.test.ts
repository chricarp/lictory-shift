import { expect, test } from "vitest";
import { requestedAction } from "./requests.ts";

test("an action reads as what it does, and nothing in it is left out", () => {
  expect(requestedAction({ kind: "command", request: "npm test\ncwd /x" })).toBe(
    "npm test\ncwd /x",
  );
  expect(requestedAction({ command: "make", cwd: "/x" })).toMatch(/^make\n[^]*\/x$/);
  expect(requestedAction("make")).toBe("make");
  expect(requestedAction(null)).toBeNull();
  for (const more of [
    { kind: "command", request: "make", env: "production" },
    { command: "make", cwd: "/x", kind: "command" },
    { command: "make" },
  ])
    for (const value of Object.values(more)) expect(requestedAction(more)).toContain(value);
});
