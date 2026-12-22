import { expect, test } from "vitest";
import { fromPairs, toPairs } from "./environment-form.ts";

test("variables survive the form, also with an equals sign in the value", () => {
  const all = { Authorization: "Bearer ${TOKEN}", QUERY: "a=b" };
  expect(fromPairs(toPairs(all))).toEqual(all);
  expect(() => fromPairs("no value")).toThrow("NAME=value");
});
