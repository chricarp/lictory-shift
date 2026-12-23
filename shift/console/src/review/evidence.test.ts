import type { JobEventView } from "@lictory/shift-contracts/api";
import { expect, test } from "vitest";
import { agentRuns, isCheck, planSteps } from "@lictory/shift-contracts/evidence";

test.each([
  ["npm test", true],
  ["cd api && pnpm --filter pay test -- --run", true],
  ["CI=1 npx vitest run src/a.test.ts", true],
  ["bash -lc 'go test ./...'", true],
  ["./gradlew :api:test", true],
  ["node --test", true],
  ["python3 -m pytest -q", true],
  ["pnpm run lint", true],
  ["npx tsc --noEmit", true],
  ["cargo clippy", true],
  ["cat test/refund.test.ts", false],
  ["git add test", false],
  ["ls tests && rg test src", false],
  ["go run ./cmd", false],
])("%s: %s", (command, check) => expect(isCheck(command)).toBe(check));

let seq = 0;
const event = (type: string, data: Record<string, unknown>): JobEventView => ({
  seq: ++seq,
  generation: 1,
  type,
  at: new Date(seq * 1000).toISOString(),
  data,
});
const ran = (command: string, exitCode: number | null, over = {}) =>
  event("command", {
    itemId: `c${seq}`,
    command,
    exitCode,
    status: exitCode ? "failed" : "completed",
    ...over,
  });
const results = (events: JobEventView[], tool?: string) =>
  agentRuns(events, tool).map((r) => [r.command, r.result]);

test("each check says how its last run exited, whatever ran after it", () => {
  expect(
    results([
      ran("npm run lint", 0),
      ran("npm test", 1),
      ran("npm test", 0),
      ran("git commit -am Done", 0),
      ran("sed -n 1,40p src/a.ts", 0),
    ]),
  ).toEqual([
    ["npm run lint", "passed"],
    ["npm test", "passed"],
  ]);
});

test("a hidden or missing exit code is not a pass", () => {
  const events = [
    ran("npm test | tail -5", 0),
    ran("npm run lint || true", 0),
    ran("npx tsc", null),
  ];
  expect(results(events).map(([, result]) => result)).toEqual(["unclear", "unclear", "unclear"]);
});

test("a check that ran before the last edit is no proof for the commit", () => {
  const stale = (events: JobEventView[]) => agentRuns(events).map((r) => r.beforeLastEdit);
  const edit = () => event("file_change", { itemId: "e", files: [{ path: "a.ts" }] });
  const run = ran("npm test", 0, { itemId: "t" });
  expect(stale([edit(), run])).toEqual([false]);
  expect(stale([run, edit()])).toEqual([true]);
  // Run again after the edit.
  expect(stale([run, edit(), ran("npm test", 0)])).toEqual([false]);
  // Edited while it ran.
  expect(stale([ran("npm test", null, { itemId: "t", status: "running" }), edit(), run])).toEqual([
    true,
  ]);
  // The machine compared the files: a shell command wrote one, or an edit was taken back.
  expect(stale([run, event("checked", { same: [], changed: ["t"] })])).toEqual([true]);
  expect(stale([run, edit(), event("checked", { same: ["t"], changed: [] })])).toEqual([false]);
});

test("ticked and open steps of a plan", () => {
  expect(planSteps("- [x] One\n- [ ] Two\n  * [ ] Three").map((s) => s.done)).toEqual([
    true,
    false,
    false,
  ]);
});

// Excerpts from the real engines with scripted models. Only command output is shortened.
test("Claude Code reports success without an exit code, and a denied proposal as failed", () => {
  const command = "npm test";
  const itemId = "S-oHMW2Cz2b7l8hpfT1xpT";
  const proposal = event("command", { itemId, command, status: "running" });
  const allow = event("request_answered", { decision: "approve", title: command });
  const deny = event("request_answered", { decision: "deny", title: command });
  const over = (status: string, output: string) =>
    event("command", { itemId, command, status, output });
  const passed = over("completed", "ℹ pass 2\nℹ fail 0");
  expect(results([proposal, allow, passed], "claude")).toEqual([[command, "passed"]]);
  const said = over("failed", "The user declined this tool call and said:\nLater");
  expect(results([proposal, deny, said], "claude")).toEqual([[command, "denied"]]);
  const declined = over("failed", "Error: User declined tool execution.");
  expect(results([proposal, declined], "claude")).toEqual([[command, "denied"]]);
  expect(results([proposal], "claude")).toEqual([[command, "not_run"]]);
});

test("Codex distinguishes an empty suite from a failure", () => {
  const a = { itemId: "Bt0Ij4ZWrE4iMXjjdiYO0d", command: "/bin/sh -lc 'node --test'" };
  const b = { itemId: "fVyh2TmfNZ_bEhxnCl2LVi", command: "/bin/sh -lc 'npm test'" };
  const log = [
    event("command", { ...a, status: "running" }),
    event("command", { ...a, status: "completed", output: "ℹ tests 0", exitCode: 0 }),
    event("command", { ...b, status: "running" }),
    event("command", { ...b, status: "failed", output: "npm error code ENOENT", exitCode: 254 }),
  ];
  expect(results(log, "codex")).toEqual([
    [a.command, "not_run"],
    [b.command, "failed"],
  ]);
});

test("OpenCode shell exits belong to the attempt that ran them", () => {
  const events = [
    event("request_answered", { decision: "deny", title: "npm test" }),
    { ...ran("npm test", 0), generation: 2 },
    ran("npm run lint", 2, { status: "completed" }),
    ran("npm run build", null),
    ran("npm test\necho ok", 0),
    ran("test -f package.json", 0),
    ran("npm ci", 0),
    ran("npm run verify", 0, { itemId: "setup" }),
  ];
  expect(results(events, "opencode")).toEqual([
    ["npm test", "passed"],
    ["npm run lint", "failed"],
    ["npm run build", "unclear"],
    ["npm test\necho ok", "unclear"],
  ]);
});
