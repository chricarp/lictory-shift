import { z } from "zod";
import type { JobEventView } from "./api.ts";

// The checks an agent ran itself and how they exited, read from the job's log. Facts, not proof: only
// the code host proves a commit.

export const agentRun = z.object({
  command: z.string(),
  result: z.enum(["passed", "failed", "unclear", "denied", "not_run"]),
  at: z.string(),
  output: z.string().nullable(),
  /** The files changed since, so it says nothing about the commit. */
  beforeLastEdit: z.boolean(),
});
export type AgentRun = z.infer<typeof agentRun>;

const runners = new Set(
  "npx bunx npm pnpm yarn bun deno run exec dlx uv poetry bundle python python3 make just task nx turbo sudo time env node".split(
    " ",
  ),
);
/** Flags whose next word is their value. */
const valued = new Set(["--filter", "-F", "--prefix", "-C", "--cwd", "--workspace", "-w"]);
const tools =
  /^(?:tests?|vitest|jest|mocha|pytest|py\.test|rspec|phpunit|ctest|tox|ava|playwright|cypress|unittest|e2e|lint|eslint|oxlint|ruff|biome|golangci-lint|stylelint|rubocop|flake8|shellcheck|typecheck|type-check|check-types|types|tsc|mypy|pyright|build|checks?|verify|ci|validate)(?::|$)/;
/** Tools whose own subcommand says what they do. */
const nested = new Set("go cargo dotnet mvn mvnw gradle gradlew swift mix".split(" "));
const sub = /(?:^|:)(?:\w*Test|test|nextest|verify|check)$|^(?:vet|clippy|build|package|compile)$/;

export function isCheck(command: string): boolean {
  const inner =
    /^(?:\S*\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1\s*$/.exec(command)?.[2] ?? command;
  for (const part of inner.split(/&&|\|\||[;|\n]/)) {
    const words = part.trim().split(/\s+/);
    if (/^(?:test(?:\s|$)|npm\s+ci(?:\s|$))/.test(part.trim())) continue;
    let value = false;
    for (const [i, raw] of words.entries()) {
      if (value) value = false;
      else if (valued.has(raw)) value = true;
      else if (raw === "--test") return true;
      else if (raw.startsWith("-") || /^\w+=/.test(raw)) continue;
      else {
        const word = raw.split("/").at(-1)!;
        if (nested.has(word)) {
          if (words.slice(i + 1).some((next) => sub.test(next))) return true;
          break;
        }
        if (tools.test(word)) return true;
        if (!runners.has(word)) break;
      }
    }
  }
  return false;
}
/** The exit code belongs to something else than the check. */
const hidden = (command: string) =>
  (/(?<!\|)\|(?!\|)/.test(command) && !command.includes("pipefail")) ||
  /\|\||[;\n]\s*\S/.test(command);
const emptySuite = /^(?:[ℹ#]\s*tests 0|no tests (?:found|ran)|ran 0 tests?)\b/im;

const text = (value: unknown) => (typeof value === "string" ? value : "");
const ids = (value: unknown) => (Array.isArray(value) ? (value as string[]) : []);
/** The last run of each check in the log of attempts that are over. */
export function agentRuns(events: readonly JobEventView[], codingTool?: string): AgentRun[] {
  const runs = new Map<string, AgentRun & { itemId: unknown; generation: number }>();
  const denied = new Map<string, number>();
  for (const { type, data, at, generation } of events) {
    const mine = () => [...runs.values()].filter((run) => run.generation === generation);
    if (type === "file_change" && data.failed === undefined)
      for (const run of mine()) run.beforeLastEdit = true;
    // The machine compared the files. That also sees what a command wrote, and an edit taken back.
    if (type === "checked")
      for (const run of mine()) {
        if (ids(data.same).includes(text(run.itemId))) run.beforeLastEdit = false;
        if (ids(data.changed).includes(text(run.itemId))) run.beforeLastEdit = true;
      }
    if (type === "request_answered" && data.decision === "deny")
      denied.set(text(data.title), generation);
    if (type !== "command" || data.itemId === "setup") continue;
    const command = text(data.command).trim();
    if (!isCheck(command)) continue;
    // What nobody reported on again was cut off, or never allowed.
    let result: AgentRun["result"] = "not_run";
    const output = text(data.output) || null;
    if (data.status !== "running") {
      const declined = denied.get(command) === generation;
      denied.delete(command);
      if (
        (declined && data.status === "failed") ||
        output === "Error: User declined tool execution."
      )
        result = "denied";
      else if (data.status === "failed" || (typeof data.exitCode === "number" && data.exitCode))
        result = "failed";
      else if (emptySuite.test(output ?? "")) result = "not_run";
      // Claude Code gives no exit code, and says "failed" when there was one.
      else if (
        data.status === "completed" &&
        !hidden(command) &&
        (data.exitCode === 0 || (codingTool === "claude" && !data.agent))
      )
        result = "passed";
      else result = "unclear";
    }
    const { itemId } = data;
    const before = runs.get(command);
    // It ran while something was edited.
    const beforeLastEdit =
      before?.itemId === itemId && before?.generation === generation && before.beforeLastEdit;
    runs.delete(command);
    runs.set(command, { command, result, at, output, beforeLastEdit, itemId, generation });
  }
  return [...runs.values()].map(({ itemId: _item, generation: _generation, ...run }) => run);
}

export const planSteps = (plan: string) =>
  [...plan.matchAll(/^\s*(?:[-*]|\d+\.)\s+\[(.)\]\s+(.+)$/gm)].map(([, mark, step]) => ({
    done: mark!.toLowerCase() === "x",
    text: step!,
  }));
