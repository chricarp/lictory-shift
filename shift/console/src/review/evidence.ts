import type { JobEventView } from "@lictory/shift-contracts/api";

// What the agent itself ran and left open, read from the job's log. It is what the log shows, not
// proof: only the code host proves a commit.

export type Ran = {
  what: "Tests" | "Lint" | "Types" | "Build" | "Checks";
  command: string;
  /** `unclear`: its exit code says nothing about it, or there is none. */
  result: "passed" | "failed" | "running" | "unclear";
  at: string;
  output: string | null;
};
export type Local = {
  /** Its last run of each command after the last edit. */
  after: Ran[];
  /** Ran only before the last edit, so it says nothing about this change. */
  before: Ran[];
  openSteps: string[];
  /** The last edit is among these events. Otherwise older ones may tell more. */
  edited: boolean;
};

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
  (/(?<!\|)\|(?!\|)/.test(command) && !command.includes("pipefail")) ||
  /\|\|\s*(?:true|:|echo)|;\s*(?:echo|true)\b/.test(command);

const text = (value: unknown) => (typeof value === "string" ? value : "");
const edits = (event: JobEventView) =>
  event.type === "file_change" ||
  (event.type === "tool" && event.data.by && event.data.name === "projects.writeFile");

export function localEvidence(events: readonly JobEventView[]): Local {
  const runs = new Map<string, Ran & { seq: number }>();
  let edited = -1;
  let plan = "";
  let generation = 0;
  // A running command is written again when it ends. It counts from where it began.
  const began = new Map<string, number>();
  for (const event of events) {
    const { type, data, seq } = event;
    if (edits(event)) edited = seq;
    else if (type === "plan" && !data.agent)
      [plan, generation] = [text(data.text), event.generation];
    else if (type === "command") {
      const command = text(data.command).trim();
      const what = kindOf(command);
      if (!what) continue;
      const id = `${event.generation}:${text(data.itemId)}`;
      if (!began.has(id)) began.set(id, seq);
      const ended = data.status === "completed" || data.status === "failed";
      runs.delete(command);
      runs.set(command, {
        what,
        command,
        at: event.at,
        output: text(data.output) || null,
        seq: began.get(id)!,
        result: !ended
          ? "running"
          : hidden(command)
            ? "unclear"
            : data.exitCode === 0
              ? "passed"
              : typeof data.exitCode === "number" || data.status === "failed"
                ? "failed"
                : "unclear",
      });
    }
  }
  const all = [...runs.values()];
  const plain = ({ what, command, result, at, output }: Ran): Ran => ({
    what,
    command,
    result,
    at,
    output,
  });
  return {
    edited: edited >= 0,
    after: all.filter((r) => r.seq > edited).map(plain),
    before: all.filter((r) => r.seq < edited).map(plain),
    // A later attempt answers to what people sent it, not to the first plan.
    openSteps:
      generation === events.at(-1)?.generation
        ? planSteps(plan).flatMap((s) => (s.done ? [] : [s.text]))
        : [],
  };
}

export const planSteps = (plan: string) =>
  [...plan.matchAll(/^\s*(?:[-*]|\d+\.)\s+\[(.)\]\s+(.+)$/gm)].map(([, mark, step]) => ({
    done: mark!.toLowerCase() === "x",
    text: step!,
  }));
