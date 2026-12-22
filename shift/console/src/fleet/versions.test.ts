import { expect, test } from "vitest";
import type { Node } from "./fleet.tsx";
import { versionState } from "./versions.ts";

const state = (machine: object, hub: string | null = "2") =>
  versionState({ machine: { version: "1", updates: true, ...machine } as Node["machine"] }, hub);

test("a node is measured against the version this hub gives", () => {
  expect(state({ version: "2" })).toBeNull();
  expect(state({}, null)).toBeNull();
  expect(state({})).toBe("pending");
  expect(state({ updates: false })).toBe("outdated");
  expect(state({ updating: "2" })).toBe("updating");
  expect(state({ updates: false, updateFailed: "2" })).toBe("failed");
});
test("a failure with an older version does not count against this one", () => {
  expect(state({ updateFailed: "1.5" })).toBe("pending");
});
