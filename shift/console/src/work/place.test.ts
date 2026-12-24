import { expect, test } from "vitest";
import { nearest } from "./place.ts";

test("the opened row, or whatever took its place", () => {
  const rows = ["a", "b", "c", "d"];
  expect(nearest(rows, 1, ["x", "a", "b", "c"])).toBe(2);
  expect(nearest(rows, 1, ["a", "c", "d", "b2"])).toBe(1);
  expect(nearest(rows, 3, ["a", "b"])).toBe(1);
  expect(nearest(rows, 0, ["x"])).toBe(-1);
});
