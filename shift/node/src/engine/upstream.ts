import { readFileSync } from "node:fs";

// The engine speaks to its agents as an app on a person's desk. What is not true in a job is changed
// here, in memory, when the engine loads: its files stay as upstream built them. Every change must
// find its place exactly once, or the engine does not start and says which one failed.
// `seams.json` lists these places; `upstream.test.ts` checks them against the built engine.

export type Change = {
  name: string;
  /** The beginning of the bundle's file name. */
  file: string;
  /** The source of a regular expression. */
  find: string;
  /** As for `String.replace`. */
  put: string;
};

/** The tools of the engine that do in a job what they say. The agent does not see the others. */
export const tools = [
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  "task_cancel",
  "t3_thread_wait",
  "t3_thread_send",
  "t3_thread_read",
  "t3_thread_list",
  "t3_thread_interrupt",
  "t3_background_wait",
  "tool_search",
  "tool_call",
];

const briefing = `## Lictory Shift

You work on one job, in a sandbox made for it. Nobody watches: people read your result and the change later.

- Shift publishes the job's branch and opens the pull request when you are done. You cannot do either, nor schedule work, start other jobs or ask for passwords. If something you need is missing, do what is possible without it and say so in your result.
- Subagents: use your native tool for your own model. Use \`delegate_task\` for the job's helpers, which are other agents and models; \`orchestrator_capabilities\` lists them, once is enough. If your instructions name no helpers there are none.
- Shift saves and publishes only the parent repository. Do not edit inside submodules. Point the parent at commits already on their hosts.
- A helper works in your folder unless you set \`isolation:"worktree"\`, which you need when both of you edit files. Only this folder's branch is published: merge what a helper committed in a worktree into it.
- After a \`delegate_task\` in the background, end your turn when you have nothing else to do. You are woken when it is done. Do not poll.
- The job ends with your turn, and whatever still runs ends with it. If you left a command running whose result matters, call \`t3_background_wait\` with its task ids before you end your turn. A development server needs nothing.
- As a subagent or helper, do the work yourself and start no others unless your task says to.`;

export const changes: Change[] = [
  {
    name: "what the engine tells its agents",
    file: "orchestrationInstructions-",
    find: "const t3CodeOrchestrationSections=\\(",
    put: `const t3CodeOrchestrationSections=()=>[${JSON.stringify(briefing).replaceAll("$", "$$$$")}],upstreamSections=(`,
  },
  {
    name: "linking pull requests",
    file: "orchestrationInstructions-",
    find: "<pull_request_linking>[\\s\\S]*?</pull_request_linking>",
    put: "",
  },
  {
    name: "how to show files to a person",
    file: "orchestrationInstructions-",
    find: " You can embed images, video[^<]*(?=</runtime_info>)",
    put: "",
  },
  {
    name: "the list of tools to search for",
    file: "orchestrationInstructions-",
    find: ", or optional tools like `preview_\\*`[^)]*\\)",
    put: ")",
  },
  {
    name: "the tools themselves",
    file: "server-",
    find: "addTool:(\\w+)\\(function\\*\\((\\w+)\\)\\{",
    put: `addTool:$1(function*($2){if(!${JSON.stringify(tools)}.includes($2.tool.name))return;`,
  },
  {
    // Upstream cuts it at 400 characters. A person decides about all of it.
    name: "what Claude Code asks permission for",
    file: "ClaudeAdapter-",
    find: "function summarizeClaudeToolRequest\\((\\w+),(\\w+)\\)\\{",
    put: "function summarizeClaudeToolRequest($1,$2){{let{command:c,description:d,...more}=claudeNativeToolInputValue($2)??{};return typeof c==`string`?`${$1}: ${c}${Object.keys(more).length?`\\n${JSON.stringify(more)}`:``}`:`${$1}: ${JSON.stringify(claudeNativeToolInputValue($2))}`}",
  },
];

/** Applies the changes of one file. Exported for the test and run in the sandbox: it stands alone. */
export function changed(text: string, wanted: Change[]): string {
  for (const { name, find, put } of wanted) {
    const found = text.match(new RegExp(find, "g"))?.length ?? 0;
    if (found !== 1)
      throw new Error(
        `This version of the engine does not fit this version of Shift: "${name}" is there ${found} times instead of once.`,
      );
    text = text.replace(new RegExp(find), put);
  }
  return text;
}

/** A module for `node --import`, in front of the engine at `bin`. */
export const preload = () => `import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const changes = ${JSON.stringify(changes)};
const changed = ${changed.toString()};
const folder = dirname(realpathSync(process.argv[1]));
const texts = new Map();
for (const file of new Set(changes.map((c) => c.file))) {
  const names = readdirSync(folder).filter((n) => n.startsWith(file) && n.endsWith(".mjs"));
  const fits = names.filter((n) => {
    const text = readFileSync(join(folder, n), "utf8");
    return changes.some((c) => c.file === file && new RegExp(c.find).test(text));
  });
  if (fits.length !== 1) throw new Error("This version of the engine does not fit this version of Shift: " + file + "*.mjs");
  const path = join(folder, fits[0]);
  texts.set(path, changed(readFileSync(path, "utf8"), changes.filter((c) => c.file === file)));
}
registerHooks({
  load(url, context, next) {
    const source = url.startsWith("file:") ? texts.get(fileURLToPath(url)) : undefined;
    return source === undefined ? next(url, context) : { format: "module", source, shortCircuit: true };
  },
});
`;

/** For tests and the seams check: applies all changes to the engine in `folder`. */
export function fitsEngine(folder: string, names: string[]): void {
  for (const file of new Set(changes.map((c) => c.file))) {
    const wanted = changes.filter((c) => c.file === file);
    const texts = names
      .filter((n) => n.startsWith(file) && n.endsWith(".mjs"))
      .map((n) => readFileSync(`${folder}/${n}`, "utf8"))
      .filter((text) => wanted.some((c) => new RegExp(c.find).test(text)));
    if (texts.length !== 1)
      throw new Error(`No single file ${file}*.mjs holds the changed places.`);
    changed(texts[0]!, wanted);
  }
}
