import { expect, test } from "vitest";
import { known, triesAgain } from "./format.ts";

test("a time to try again that is over is not shown", () => {
  const until = "2026-01-01T10:00:00Z";
  expect(triesAgain(until, Date.parse(until) - 1000)).not.toBe("");
  expect(triesAgain(until, Date.parse(until) + 1000)).toBe("");
});

test("an amount says when some calls have no price", () => {
  expect(known({ costMicroUsd: 26_980_000, unpriced: 0 })).toBe("$26.98");
  expect(known({ costMicroUsd: 26_980_000, unpriced: 4 })).toBe("$26.98 known");
  expect(known({ costMicroUsd: null, unpriced: 4 })).toBe("Unknown");
});
