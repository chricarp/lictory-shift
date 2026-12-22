import type { JobView } from "@lictory/shift-contracts/api";
import { Link } from "@tanstack/react-router";
import { ArrowDown, ArrowUp } from "lucide-react";
import { memo, type KeyboardEvent } from "react";
import { ChangeChip } from "../job/change-chip.tsx";
import { StateIcon } from "../job/state-icon.tsx";
import { visibleText, cost } from "../lib/format.ts";
import { Button } from "../ui/button.tsx";
import { Avatar, Time } from "../ui/bits.tsx";

const rows = () => [...document.querySelectorAll<HTMLElement>("#main [data-row]")];
/** Moves focus through the jobs of the page, so Enter opens and everything else keeps working. */
export function moveRow(step: 1 | -1) {
  const all = rows();
  const now = all.indexOf(document.activeElement as HTMLElement);
  const next = all[now === -1 ? (step === 1 ? 0 : all.length - 1) : now + step];
  next?.focus();
  next?.scrollIntoView({ block: "nearest" });
}
export const rowKeys = (event: KeyboardEvent) => {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  if (!(event.target as HTMLElement).matches("[data-row]")) return;
  event.preventDefault();
  moveRow(event.key === "ArrowDown" ? 1 : -1);
};

/** Why it does not run, or what the person should know first. */
const noteOf = (job: JobView) =>
  job.openRequests > 0
    ? "Needs an answer"
    : ["queued", "held", "waiting", "canceled"].includes(job.state)
      ? job.reason
      : null;

export const JobRow = memo(function JobRow({
  job,
  note,
  dismiss,
}: {
  job: JobView;
  note?: string;
  dismiss?: () => void;
}) {
  const words = note ?? noteOf(job);
  const at = job.endedAt ?? job.startedAt ?? job.createdAt;
  return (
    <li className="flex items-center border-b last:border-b-0">
      <Link
        data-row
        to="/jobs/$jobId"
        params={{ jobId: job.id }}
        className="grid min-w-0 flex-1 min-h-11 grid-cols-[1rem_minmax(0,1fr)_auto] items-center gap-x-3 px-4 py-1.5 transition-colors hover:bg-muted/60 focus-visible:bg-muted/60 focus-inset max-md:py-2.5 md:grid-cols-[1rem_4.25rem_minmax(0,1fr)_auto] md:px-5"
      >
        <StateIcon state={job.state} className="max-md:self-start max-md:mt-0.5" />
        <span className="truncate font-mono text-xs text-muted-foreground max-md:hidden">
          {job.name}
        </span>
        <span className="flex min-w-0 gap-x-3 max-md:flex-col md:items-center">
          <span className="flex min-w-0 items-center gap-1.5 md:shrink">
            {job.priority !== "normal" &&
              (job.priority === "urgent" ? (
                <ArrowUp className="size-3.5 shrink-0 text-destructive" aria-label="Urgent" />
              ) : (
                <ArrowDown
                  className="size-3.5 shrink-0 text-muted-foreground"
                  aria-label="Low priority"
                />
              ))}
            <span className="min-w-0 truncate font-medium" title={visibleText(job.title)}>
              {visibleText(job.title)}
            </span>
          </span>
          <span className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground md:flex-1">
            <span className="shrink-0 font-mono md:hidden">{job.name}</span>
            {words && <span className="min-w-0 truncate">{words}</span>}
          </span>
        </span>
        <span className="flex items-center gap-3 max-md:flex-col max-md:items-end max-md:gap-1.5">
          <ChangeChip change={job.change} />
          <span className="flex items-center gap-3">
            {job.usage.costMicroUsd !== null && job.usage.costMicroUsd > 0 && (
              <span className="text-xs text-muted-foreground tabular-nums max-lg:hidden">
                {cost(job.usage.costMicroUsd)}
              </span>
            )}
            <span className="w-24 truncate text-xs text-muted-foreground max-lg:hidden">
              {job.profile?.name}
            </span>
            <span className="max-md:hidden">
              {job.requestedBy ? (
                <Avatar name={job.requestedBy.name} />
              ) : (
                <span className="block size-5" />
              )}
            </span>
            <Time at={at} className="min-w-8 text-right text-xs" />
          </span>
        </span>
      </Link>
      {dismiss && (
        <Button
          size="sm"
          variant="ghost"
          className="mr-2"
          aria-label={`Dismiss ${job.name}`}
          onClick={dismiss}
        >
          Dismiss
        </Button>
      )}
    </li>
  );
});
