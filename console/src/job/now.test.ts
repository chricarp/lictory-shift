import { expect, it } from "vitest";
import type { Entry } from "../lib/transcript.ts";
import { doingNow, planOf } from "./now.ts";

const base = { seq: 1, at: "2026-01-01T00:00:00Z" };
const command = (title: string, status: "running" | "completed"): Entry => ({
  ...base,
  key: title,
  kind: "command",
  title,
  status,
});

it("names the command that still runs, not what came after it", () => {
  const entries: Entry[] = [
    command("pnpm test\n--all", "running"),
    { ...base, key: "t", kind: "thinking", title: "Thinking", status: "completed" },
  ];
  expect(doingNow(entries)?.what).toBe("pnpm test");
});
it("says what was last when nothing runs", () => {
  expect(doingNow([command("ls", "completed")])).toMatchObject({ words: "Ran", what: "ls" });
  expect(doingNow([])).toBeNull();
});
it("reads the newest plan of the job's own agent", () => {
  const plan = (key: string, text: string, from?: string): Entry => ({
    ...base,
    key,
    kind: "plan",
    text,
    ...(from && { from }),
  });
  const entries = [
    plan("a", "- [ ] one"),
    plan("b", "- [x] one\n- [ ] two"),
    plan("c", "- [ ] x", "helper"),
  ];
  expect(planOf(entries)).toEqual([
    { done: true, text: "one" },
    { done: false, text: "two" },
  ]);
});
