import type { JobEventView } from "@lictory/shift-contracts/api";
import { expect, test } from "vitest";
import { kindOf, localEvidence, planSteps } from "@lictory/shift-contracts/evidence";

test.each([
  ["npm test", "Tests"],
  ["cd api && pnpm --filter pay test -- --run", "Tests"],
  ["CI=1 npx vitest run src/a.test.ts", "Tests"],
  ["bash -lc 'go test ./...'", "Tests"],
  ["./gradlew :api:test", "Tests"],
  ["node --test", "Tests"],
  ["python3 -m pytest -q", "Tests"],
  ["pnpm run lint", "Lint"],
  ["npx tsc --noEmit", "Types"],
  ["cargo clippy", "Lint"],
  ["cat test/refund.test.ts", null],
  ["git add test", null],
  ["ls tests && rg test src", null],
  ["go run ./cmd", null],
])("%s is %s", (command, what) => expect(kindOf(command)).toBe(what));

let seq = 0;
const event = (type: string, data: Record<string, unknown>, generation = 1): JobEventView => ({
  seq: ++seq,
  generation,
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
const edit = () => event("file_change", { files: [{ path: "a", kind: "modify" }] });

test("only what ran after the last edit speaks for the change, and the last run counts", () => {
  const { after, before } = localEvidence([
    ran("npm run lint", 0),
    edit(),
    ran("npm test", 1),
    ran("npm test", 0),
    ran("npm run build", 0),
    ran("git status", 0),
  ]);
  expect(after.map((r) => [r.what, r.result])).toEqual([
    ["Tests", "passed"],
    ["Build", "passed"],
  ]);
  expect(before.map((r) => r.what)).toEqual(["Lint"]);
});

test("a run that began before the edit does not count, whenever it ended", () => {
  const start = event("command", { itemId: "x", command: "npm test", status: "running" });
  const { after, before } = localEvidence([
    start,
    edit(),
    event("command", { itemId: "x", command: "npm test", status: "completed", exitCode: 0 }),
  ]);
  expect([after.length, before.length]).toEqual([0, 1]);
});

test("a hidden or missing exit code is not a pass", () => {
  const results = localEvidence([
    ran("npm test | tail -5", 0),
    ran("npm run lint || true", 0),
    ran("npx tsc", null),
  ]).after.map((r) => r.result);
  expect(results).toEqual(["unclear", "unclear", "unclear"]);
});

test("open plan steps are those of the attempt that ended last", () => {
  const plan = event("plan", { text: "- [x] One\n- [ ] Two\n  * [ ] Three" });
  expect(planSteps(plan.data.text as string).map((s) => s.done)).toEqual([true, false, false]);
  expect(localEvidence([plan, edit()]).openSteps).toEqual(["Two", "Three"]);
  expect(localEvidence([plan, event("assigned", {}, 2)]).openSteps).toEqual([]);
});

// Excerpts from the real engines with scripted models. Only command output is shortened.
test("Claude Code reports success without an exit code, and a denied proposal as failed", () => {
  const attempt = { generation: 1, endedAt: "now", headSha: "abc" };
  const command = "npm test";
  const itemId = "S-oHMW2Cz2b7l8hpfT1xpT";
  const proposal = event("command", { itemId, command, status: "running" });
  const changed = edit();
  const allow = event("request_answered", { decision: "approve", title: command });
  const done = event("command", {
    itemId,
    command,
    status: "completed",
    output: "ℹ pass 2\nℹ fail 0",
  });
  expect(localEvidence([proposal, changed, allow, done], attempt, "claude").after[0]?.result).toBe(
    "passed",
  );
  const denied = "66UYJjL9Aeu34jdY-x9rpB";
  expect(
    localEvidence(
      [
        event("command", { itemId: denied, command, status: "running" }),
        edit(),
        event("request_answered", { decision: "deny", title: command }),
        event("command", {
          itemId: denied,
          command,
          status: "failed",
          output: "Error: User declined tool execution.",
        }),
      ],
      attempt,
      "claude",
    ).after[0]?.result,
  ).toBe("denied");
  expect(localEvidence([proposal], attempt, "claude").after[0]?.result).toBe("not_run");
});

test("Codex distinguishes an empty suite from a failure and scopes runs to the attempt", () => {
  const a = { itemId: "Bt0Ij4ZWrE4iMXjjdiYO0d", command: "/bin/sh -lc 'node --test'" };
  const b = { itemId: "fVyh2TmfNZ_bEhxnCl2LVi", command: "/bin/sh -lc 'npm test'" };
  const log = [
    event("command", { ...a, status: "running" }),
    event("command", { ...a, status: "completed", output: "ℹ tests 0", exitCode: 0 }),
    event("command", { ...b, status: "running" }),
    event("command", { ...b, status: "failed", output: "npm error code ENOENT", exitCode: 254 }),
  ];
  const attempt = { generation: 1, endedAt: "now", headSha: "abc" };
  const local = localEvidence(log, attempt, "codex");
  expect(local.after.map((r) => r.result)).toEqual(["not_run", "failed"]);
  expect(localEvidence(log, { ...attempt, generation: 2 }).after).toEqual([]);
  expect(localEvidence([...log, event("tool", { by: {}, name: "terminal.open" })]).after).toEqual(
    [],
  );
  expect(localEvidence([...log, ran("sed -i s/a/b/ src/a", 0)]).after).toEqual([]);
});
