import type { JobDetail } from "@lictory/shift-contracts/api";
import { useQuery } from "@tanstack/react-query";
import { Check, Circle } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../lib/cn.ts";
import { plural, visibleText } from "../lib/format.ts";
import { queries } from "../lib/queries.ts";
import type { Entry } from "../lib/transcript.ts";
import { fileTree, inOrder } from "../review/diff.ts";
import { Lines } from "../review/files.tsx";
import { Button } from "../ui/button.tsx";
import { planOf } from "./now.ts";

const Part = ({
  title,
  note,
  children,
}: {
  title: string;
  note?: ReactNode;
  children: ReactNode;
}) => (
  <section className="border-b px-4 py-3 last:border-b-0">
    <h2 className="mb-1.5 flex items-center gap-2 text-xs font-semibold text-muted-foreground">
      <span className="flex-1">{title}</span>
      {note}
    </h2>
    {children}
  </section>
);
const FEW = 14;
/** Beside the activity: how far the plan is and which files changed so far. */
export function Progress({
  job,
  entries,
  review,
}: {
  job: JobDetail;
  entries: readonly Entry[];
  review: () => void;
}) {
  const { data: diff } = useQuery(queries.diff(job.id));
  const steps = planOf(entries);
  const files = inOrder(fileTree(diff?.files ?? []));
  const next = steps.findIndex((s) => !s.done);
  if (!steps.length && !files.length) return null;
  return (
    <aside aria-label="Progress" className="w-72 shrink-0 overflow-y-auto border-l max-lg:hidden">
      {steps.length > 0 && (
        <Part title="Plan" note={`${steps.filter((s) => s.done).length} of ${steps.length}`}>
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
                <span
                  className={cn(
                    "min-w-0 wrap-anywhere",
                    i === next ? "font-medium" : "text-muted-foreground",
                  )}
                >
                  {visibleText(step.text)}
                </span>
              </li>
            ))}
          </ol>
        </Part>
      )}
      {files.length > 0 && (
        <Part title={plural(files.length, "file")} note={diff?.live && "last checkpoint"}>
          <ul className="space-y-1">
            {files.slice(0, FEW).map((f) => (
              <li key={f.path} className="flex items-center gap-2">
                <span
                  className="min-w-0 flex-1 truncate font-mono text-xs"
                  title={visibleText(f.path)}
                >
                  {visibleText(f.path.split("/").at(-1)!)}
                </span>
                <Lines added={f.additions} deleted={f.deletions} />
              </li>
            ))}
          </ul>
          <Button size="sm" className="mt-2.5 w-full" onClick={review}>
            Review
          </Button>
        </Part>
      )}
    </aside>
  );
}
