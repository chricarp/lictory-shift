import { expect, test } from "vitest";
import type { Node } from "./fleet.tsx";
import { goesFirst, versionState } from "./versions.ts";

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

test("the machine others wait for is named once, and counted over several pools", () => {
  const waits = (first: string | null, state = "waiting") =>
    ({ agents: [{ id: "claude", version: "1", state, first }] }) as unknown as Node;
  expect(goesFirst([waits("builder-1"), waits("builder-1")], "claude")).toBe("builder-1");
  expect(goesFirst([waits("builder-1"), waits("arm-1")], "claude")).toBe("2 machines");
  expect(goesFirst([waits("builder-1", "current"), waits(null)], "claude")).toBeNull();
  expect(goesFirst([waits("builder-1")], "codex")).toBeNull();
});
