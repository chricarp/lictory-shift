import { policyFloor, projectPolicy } from "@lictory/shift-contracts";
import { expect, test } from "vitest";
import { endingRules } from "./hand-over.ts";

test("a hand-over names the project's own rules, and none that the organization keeps", () => {
  const own = projectPolicy.parse({
    mergeBy: "second",
    requiredChecks: ["test", "scan"],
    protectedPaths: ["db/**"],
    reviewAgentId: "prof_1",
  });
  expect(endingRules(own)).toHaveLength(4);
  const floor = policyFloor.parse({
    mergeBy: "second",
    requiredChecks: ["scan"],
    protectedPaths: ["db/**"],
  });
  const [checks, review, ...rest] = endingRules(own, floor);
  expect(checks).toContain("test");
  expect(checks).not.toContain("scan");
  expect(review).toBeTruthy();
  expect(rest).toEqual([]);
  expect(endingRules(projectPolicy.parse({ protectedPaths: [] }))).toEqual([]);
});
