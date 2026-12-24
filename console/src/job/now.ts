import { isStep, type Entry, type Step } from "../lib/transcript.ts";
import { planSteps } from "@lictory/shift-contracts/evidence";

// What a running job does at this moment, from its log.

export type Doing = { words: string; what: string | null; at: string };
const doing: Record<Step["kind"], string> = {
  command: "Running",
  tool: "Using",
  thinking: "Thinking",
  files: "Edited",
  subagent: "Helper",
  said: "Helper reported",
};
/** The oldest command that still runs explains a silence better than the thought after it. */
export function doingNow(entries: readonly Entry[]): Doing | null {
  const open = entries.findLast(
    (e) => isStep(e) && e.status === "running" && e.kind !== "subagent",
  );
  const last =
    open ??
    entries.findLast((e) => isStep(e) || ["agent", "marker", "request", "person"].includes(e.kind));
  if (!last) return null;
  // It has what it asked for, and has not said what it does with it.
  if (last.kind === "person" || last.kind === "request")
    return {
      words: "Working",
      what: null,
      at: (last.kind === "request" && last.answer?.at) || last.at,
    };
  if (last.kind === "marker") return { words: last.text, what: null, at: last.at };
  if (last.kind === "agent") return { words: "Wrote a message", what: null, at: last.at };
  if (!isStep(last)) return null;
  const ended = last.kind === "command" && last.status !== "running";
  return {
    words: ended ? "Ran" : doing[last.kind],
    what: last.kind === "thinking" ? null : last.title.split("\n")[0]!,
    at: last.at,
  };
}
export const planOf = (entries: readonly Entry[]) => {
  const plan = entries.findLast((e) => e.kind === "plan" && !e.from);
  return plan?.kind === "plan" ? planSteps(plan.text) : [];
};
