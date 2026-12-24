import { existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { changed, fitsEngine } from "./adapt.ts";

const dist = fileURLToPath(new URL("../../../.engine/apps/server/dist", import.meta.url));

test.skipIf(!existsSync(`${dist}/bin.mjs`))("every change finds its place in the engine", () => {
  fitsEngine(dist, readdirSync(dist));
});
test("a place that is gone or there twice stops the engine and is named", () => {
  const change = { name: "the briefing", file: "a-", find: "x", put: "y" };
  expect(changed("axb", [change])).toBe("ayb");
  expect(() => changed("ab", [change])).toThrow("the briefing");
  expect(() => changed("xx", [change])).toThrow("the briefing");
});
