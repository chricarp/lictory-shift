import { z } from "zod";
import type { JobEventView } from "./api.ts";

// What the agent itself ran and left open, read from the job's log. It is what the log shows, not
// proof: only the code host proves a commit.

const run = z.object({
  what: z.enum(["Tests", "Lint", "Types", "Build", "Checks"]),
  command: z.string(),
  result: z.enum(["passed", "failed", "running", "unclear", "denied", "not_run"]),
  at: z.string(),
  output: z.string().nullable(),
});
export type Ran = z.infer<typeof run>;
export const localView = z.object({
  after: z.array(run),
  before: z.array(run),
  openSteps: z.array(z.string()),
  edited: z.boolean(),
  headSha: z.string().nullable(),
});
export type Local = z.infer<typeof localView>;

const runners = new Set(
  "npx bunx npm pnpm yarn bun deno run exec dlx uv poetry bundle python python3 make just task nx turbo sudo time env node".split(
    " ",
  ),
);
/** Flags whose next word is their value. */
const valued = new Set(["--filter", "-F", "--prefix", "-C", "--cwd", "--workspace", "-w"]);
const tools: readonly [RegExp, Ran["what"]][] = [
  [
    /^(?:tests?|vitest|jest|mocha|pytest|py\.test|rspec|phpunit|ctest|tox|ava|playwright|cypress|unittest|e2e)(?::|$)/,
    "Tests",
  ],
  [
    /^(?:lint|eslint|oxlint|ruff|biome|golangci-lint|stylelint|rubocop|flake8|shellcheck)(?::|$)/,
    "Lint",
  ],
  [/^(?:typecheck|type-check|check-types|types|tsc|mypy|pyright)(?::|$)/, "Types"],
  [/^build(?::|$)/, "Build"],
  [/^(?:check|checks|verify|ci|validate)(?::|$)/, "Checks"],
];
/** Tools whose own subcommand says what they do. */
const nested = new Set([
  "go",
  "cargo",
  "dotnet",
  "mvn",
  "mvnw",
  "gradle",
  "gradlew",
  "swift",
  "mix",
]);
const sub: readonly [RegExp, Ran["what"]][] = [
  [/(?:^|:)(?:\w*Test|test|nextest|verify)$/, "Tests"],
  [/^(?:vet|clippy)$/, "Lint"],
  [/^(?:build|package|compile)$/, "Build"],
  [/(?:^|:)check$/, "Checks"],
];

export function kindOf(command: string): Ran["what"] | null {
  const inner =
    /^(?:\S*\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1\s*$/.exec(command)?.[2] ?? command;
  for (const part of inner.split(/&&|\|\||[;|\n]/)) {
    const words = part.trim().split(/\s+/);
    let value = false;
    for (const [i, raw] of words.entries()) {
      if (value) value = false;
      else if (valued.has(raw)) value = true;
      else if (raw === "--test") return "Tests";
      else if (raw.startsWith("-") || /^\w+=/.test(raw)) continue;
      else {
        const word = raw.split("/").at(-1)!;
        if (nested.has(word)) {
          for (const next of words.slice(i + 1)) {
            const found = sub.find(([pattern]) => pattern.test(next));
            if (found) return found[1];
          }
          break;
        }
        const found = tools.find(([pattern]) => pattern.test(word));
        if (found) return found[1];
        if (!runners.has(word)) break;
      }
    }
  }
  return null;
}
/** The exit code belongs to something else than the check. */
const hidden = (command: string) =>
  (/(?<!\|)\|(?!\|)/.test(command) && !command.includes("pipefail")) || /\|\||;\s*\S/.test(command);
const emptySuite = /^(?:[ℹ#]\s*tests 0|no tests (?:found|ran)|ran 0 tests?)\b/im;

const text = (value: unknown) => (typeof value === "string" ? value : "");
export function localEvidence(
  events: readonly JobEventView[],
  attempt?: { generation: number; headSha: string | null; endedAt: unknown },
  codingTool?: string,
): Local {
  const generation = attempt?.generation ?? events.at(-1)?.generation;
  const runs = new Map<string, Ran & { seq: number }>();
  const pending = new Map<string, Ran & { seq: number; decision?: string }>();
  let edited = -1;
  let plan = "";
  let terminal = false;
  for (const { type, data, seq, generation: gen, at } of events) {
    if (gen !== generation) continue;
    if (type === "plan" && !data.agent) plan = text(data.text);
    if (type === "tool" && data.by && data.name === "terminal.open") terminal = true;
    if (
      type === "file_change" ||
      (type === "tool" && data.by && data.name === "projects.writeFile")
    )
      edited = seq;
    if (type === "request_answered" && data.decision !== "answer") {
      const match = [...pending.values()].filter((r) => r.command === data.title && !r.decision);
      if (match.length === 1) {
        match[0]!.decision = text(data.decision);
        match[0]!.seq = seq;
        if (data.decision === "deny") match[0]!.result = "denied";
      }
    }
    if (type !== "command") continue;
    const command = text(data.command).trim();
    const what = kindOf(command);
    if (!what) {
      // A shell can change the tree without a file_change event.
      if (!/^(?:git (?:status|diff|log|show)|pwd|ls|cat|rg)(?: [\w./ -]+)?$/.test(command))
        edited = seq;
      continue;
    }
    const id = text(data.itemId);
    const run = pending.get(id) ?? { what, command, at, seq, output: null, result: "running" };
    runs.set(id, run);
    if (data.status === "running") {
      pending.set(id, run);
      run.result = attempt?.endedAt ? "not_run" : "running";
      continue;
    }
    pending.delete(id);
    run.at = at;
    run.output = text(data.output) || null;
    if (run.decision === "deny" || data.output === "Error: User declined tool execution.")
      run.result = "denied";
    else if (data.status === "failed" || (typeof data.exitCode === "number" && data.exitCode !== 0))
      run.result = "failed";
    else if (what === "Tests" && emptySuite.test(run.output ?? "")) run.result = "not_run";
    else if (data.status !== "completed" || hidden(command)) run.result = "unclear";
    else
      run.result =
        data.exitCode === 0 || (codingTool === "claude" && !data.agent) ? "passed" : "unclear";
  }
  // Terminal input isn't logged. Once it opens, the transcript alone can't date the last edit.
  if (terminal) edited = Infinity;
  const latest = new Map<string, Ran & { seq: number }>();
  for (const run of [...runs.values()].toSorted((a, b) => a.seq - b.seq))
    latest.set(run.command, run);
  const all = [...latest.values()];
  const plain = ({ what, command, result, at, output }: Ran): Ran => ({
    what,
    command,
    result,
    at,
    output,
  });
  return {
    headSha: attempt?.headSha ?? null,
    edited: edited >= 0,
    after: all.filter((r) => r.seq > edited).map(plain),
    before: all.filter((r) => r.seq < edited).map(plain),
    openSteps: planSteps(plan).flatMap((s) => (s.done ? [] : [s.text])),
  };
}

export function localWarnings(local: Local, head: string | null) {
  const tests =
    local.headSha && head === local.headSha ? local.after.filter((r) => r.what === "Tests") : [];
  return [
    ...local.openSteps.map((step) => "Unchecked in the plan: " + step),
    ...(tests.some((r) => r.result === "failed")
      ? ["Local tests failed."]
      : tests.some((r) => r.result === "passed")
        ? []
        : tests.some((r) => r.result === "unclear")
          ? ["Local test result unclear."]
          : ["No recorded test after the last edit."]),
  ];
}

export const planSteps = (plan: string) =>
  [...plan.matchAll(/^\s*(?:[-*]|\d+\.)\s+\[(.)\]\s+(.+)$/gm)].map(([, mark, step]) => ({
    done: mark!.toLowerCase() === "x",
    text: step!,
  }));
