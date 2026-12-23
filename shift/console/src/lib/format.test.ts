import { expect, test } from "vitest";
import { known } from "./format.ts";

test("an amount says when some calls have no price", () => {
  expect(known({ costMicroUsd: 26_980_000, unpriced: 0 })).toBe("$26.98");
  expect(known({ costMicroUsd: 26_980_000, unpriced: 4 })).toBe("$26.98 known");
  expect(known({ costMicroUsd: null, unpriced: 4 })).toBe("Unknown");
});
