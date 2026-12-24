import { projectPolicy } from "@lictory/shift-contracts";
import { describe, expect, test } from "vitest";
import { gates, matchesPath, type Evidence, type GateInput } from "./gates.ts";
import { setupPaths } from "./setup-paths.ts";

const head = "a".repeat(40);
let clock = 0;
const says = (
  kind: Evidence["kind"],
  name: string,
  conclusion: Evidence["conclusion"],
  headSha = head,
): Evidence => ({ kind, name, conclusion, headSha, userId: null, at: new Date(++clock) });
const check = (
  over: Partial<GateInput> = {},
  policy: Parameters<typeof projectPolicy.parse>[0] = {},
) =>
  gates({
    state: "open",
    headSha: head,
    files: ["src/a.ts"],
    evidence: [],
    ...over,
    policy: projectPolicy.parse({ requiredChecks: ["test"], ...(policy as object) }),
  });
const good = [says("check", "test", "success"), says("review", "Rita", "success")];

describe("gates", () => {
  test("green checks and a person's approval open the way", () => {
    expect(check({ evidence: good })).toMatchObject({
      checks: "passed",
      review: "approved",
      blockers: [],
      automaticBlockers: [],
    });
  });
  test("evidence about another commit counts for nothing", () => {
    expect(check({ headSha: "b".repeat(40), evidence: good }).blockers).toHaveLength(2);
  });
  test("a check that never reported, was skipped or still runs blocks", () => {
    const approved = good[1]!;
    for (const evidence of [
      [approved],
      [approved, says("check", "test", "neutral")],
      [approved, says("check", "test", "pending")],
      [approved, says("check", "test", "success"), says("check", "test", "failure")],
    ])
      expect(check({ evidence }).blockers.length).toBeGreaterThan(0);
  });
  test("one reviewer's objection stands until they withdraw it", () => {
    const evidence = [...good, says("review", "Sam", "failure")];
    expect(check({ evidence }).review).toBe("changes_requested");
    expect(check({ evidence: [...evidence, says("review", "Sam", "success")] }).blockers).toEqual(
      [],
    );
  });
  test("Shift needs a required check, and a person for protected files", () => {
    expect(check({ evidence: good }, { requiredChecks: [] })).toMatchObject({
      blockers: [],
      automaticBlockers: [expect.any(String)],
    });
    const files = [".github/workflows/ci.yml"];
    expect(
      check({ evidence: [good[0]!], files }, { mergeBy: "shift" }).automaticBlockers,
    ).toHaveLength(1);
    expect(check({ evidence: good, files }).automaticBlockers).toEqual([]);
    // What the reviewing agent obeys and what the pipeline runs are part of the proof.
    for (const file of [".gitlab-ci.yml", "CLAUDE.md", "pkg/AGENTS.md", ".claude/settings.json"])
      expect(
        check({ evidence: [good[0]!], files: [file] }, { mergeBy: "shift" }).automaticBlockers,
      ).toHaveLength(1);
  });
});

test("Shift never merges by itself what setup runs, where setup has secrets of its own", () => {
  const setup = setupPaths("cd web && ../scripts/setup.sh --fast && make install");
  const merge = (file: string, evidence = [good[0]!]) =>
    check({ evidence, files: [file], setup }, { mergeBy: "shift" });
  for (const file of [
    ".devcontainer/Dockerfile",
    "package.json",
    "web/pnpm-lock.yaml",
    "scripts/setup.sh",
    "Makefile",
  ]) {
    expect(merge(file).automaticBlockers, file).toEqual([expect.stringContaining(file)]);
    expect(merge(file).blockers).toEqual([]);
    expect(merge(file, good).automaticBlockers).toEqual([]);
  }
  expect(merge("web/src/install/page.ts").automaticBlockers).toEqual([]);
  expect(
    check({ evidence: [good[0]!], files: ["package.json"] }, { mergeBy: "shift" })
      .automaticBlockers,
  ).toEqual([]);
});

test("path patterns", () => {
  expect(matchesPath(".github/workflows/**", ".github/workflows/a/b.yml")).toBe(true);
  expect(matchesPath("**/migrations/*.sql", "migrations/1.sql")).toBe(true);
  expect(matchesPath("**/migrations/*.sql", "db/migrations/x/1.sql")).toBe(false);
  expect(matchesPath("*.ts", "axts")).toBe(false);
});
