import { Check, Circle } from "lucide-react";
import { cn } from "../lib/cn.ts";
import type { Entry } from "../lib/transcript.ts";
import { Markdown } from "./markdown.tsx";
import { planOf } from "./now.ts";

/** Beside the activity: how far the plan is. */
export function Progress({ entries }: { entries: readonly Entry[] }) {
  const steps = planOf(entries);
  const next = steps.findIndex((s) => !s.done);
  if (!steps.length) return null;
  return (
    <aside
      aria-labelledby="plan"
      className="w-72 shrink-0 overflow-y-auto border-l px-4 py-3 max-lg:hidden"
    >
      <h2
        id="plan"
        className="mb-2 flex justify-between text-xs font-semibold text-muted-foreground"
      >
        Plan
        <span className="font-normal tabular-nums">
          {steps.filter((s) => s.done).length} of {steps.length}
        </span>
      </h2>
      <ol className="space-y-1.5">
        {steps.map((step, i) => (
          <li key={i} className="flex gap-2">
            {step.done ? (
              <Check className="mt-0.5 size-4 shrink-0 text-success" aria-label="Done" />
            ) : (
              <Circle
                className={cn(
                  "mt-0.5 size-4 shrink-0 p-0.5",
                  i === next ? "text-foreground" : "text-muted-foreground",
                )}
                aria-label={i === next ? "Next" : "Open"}
              />
            )}
            <Markdown
              text={step.text}
              className={cn(
                "min-w-0 text-[0.8125rem]! leading-5!",
                i === next ? "font-medium" : "text-muted-foreground",
              )}
            />
          </li>
        ))}
      </ol>
    </aside>
  );
}
