import { expect, test } from "vitest";
import { applyFloor, connectionAllowed, policyFloor } from "./floor.ts";
import { projectPolicy } from "./projects.ts";

const weak = projectPolicy.parse({
  requireHumanReview: false,
  fourEyes: false,
  protectedPaths: [],
  personalConnections: true,
});

test("an empty floor changes nothing", () => {
  expect(applyFloor(weak, policyFloor.parse({}))).toEqual(weak);
});

test("a project cannot go below the floor, and keeps what is stricter", () => {
  const floor = policyFloor.parse({
    requireHumanReview: true,
    fourEyes: true,
    requiredChecks: ["build"],
    protectedPaths: ["infra/**"],
    modelConnections: ["a", "b"],
    personalConnections: false,
  });
  expect(applyFloor(weak, floor)).toMatchObject({
    requireHumanReview: true,
    fourEyes: true,
    requiredChecks: ["build"],
    protectedPaths: ["infra/**"],
    modelConnections: ["a", "b"],
    personalConnections: false,
  });
  const strict = { ...weak, requiredChecks: ["test"], modelConnections: ["b", "c"] };
  expect(applyFloor(strict, floor)).toMatchObject({
    requiredChecks: ["build", "test"],
    modelConnections: ["b"],
  });
});

test.each([
  [null, ["a.test"], ["a.test"]],
  [["a.test"], null, ["a.test"]],
  [["api.a.test", "b.test"], ["*.a.test"], ["api.a.test"]],
  [["*.a.test"], ["api.a.test:443"], ["api.a.test:443"]],
  [["*.x.a.test"], ["*.a.test"], ["*.x.a.test"]],
  [["a.test"], ["a.test:443"], ["a.test:443"]],
  [["a.test:80"], ["a.test:443"], []],
  [["pypi.org", "evil.test"], ["registries"], ["pypi.org"]],
  [["nota.test"], ["*.a.test"], []],
  [["[fd00::1]:80"], ["[fd00::1]"], ["[fd00::1]:80"]],
])("hosts %j within %j are %j", (project, floor, both) => {
  const policy = { ...weak, allowedHosts: project };
  expect(applyFloor(policy, policyFloor.parse({ allowedHosts: floor })).allowedHosts).toEqual(both);
});

test("code goes to the organization's connections, and to personal ones only where allowed", () => {
  const shared = { id: "a", credentialKind: "workload" };
  const own = { id: "p", credentialKind: "person" };
  const standard = projectPolicy.parse({});
  expect([shared, own, null].map((c) => connectionAllowed(standard, c))).toEqual([
    true,
    false,
    true,
  ]);
  const listed = { ...weak, modelConnections: ["b"] };
  expect([shared, own, null].map((c) => connectionAllowed(listed, c))).toEqual([
    false,
    true,
    false,
  ]);
});
