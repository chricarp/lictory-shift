import type { Doing } from "@lictory/shift-contracts/band";
import type { JobView } from "@lictory/shift-contracts/api";
import { Link } from "@tanstack/react-router";
import { ArrowDown, ArrowUp } from "lucide-react";
import { memo, type KeyboardEvent, type ReactNode } from "react";
import { StateIcon } from "../job/state-icon.tsx";
import { cn } from "../lib/cn.ts";
import { cost, duration, visibleText } from "../lib/format.ts";
import { causeWords, type Tone } from "../lib/labels.ts";
import { statusOf } from "../review/standing.ts";
import { Avatar, Time, useNow } from "../ui/bits.tsx";

const rows = () => [...document.querySelectorAll<HTMLElement>("#main [data-row]")];
/** Moves focus through the jobs of the page, so Enter opens and everything else keeps working. */
export function moveRow(step: 1 | -1) {
  const all = rows();
  const now = all.findIndex((r) => (r.closest("li") ?? r).contains(document.activeElement));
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

const toneText: Record<Tone, string> = {
  neutral: "text-muted-foreground",
  info: "text-ring",
  attention: "text-warning",
  success: "text-success",
  danger: "text-destructive",
  merged: "text-merged",
};
const Ticking = ({ since }: { since: string }) => (
  <span className="text-xs whitespace-nowrap text-muted-foreground tabular-nums">
    {duration(useNow(true, 10_000) - Date.parse(since))}
  </span>
);
const prose = new Set(["Says", "Helper"]);
/** Longer than this without a sign of life is worth saying. */
const QUIET = 120_000;
function Now({ doing }: { doing: Doing }) {
  const silent = useNow(true, 10_000) - Date.parse(doing.at);
  return (
    <>
      <span className="shrink-0">{doing.words}</span>
      {doing.what && (
        <span className={cn("min-w-0 truncate", !prose.has(doing.words) && "font-mono")}>
          {visibleText(doing.what)}
        </span>
      )}
      {silent > QUIET && <span className="shrink-0">quiet for {duration(silent)}</span>}
    </>
  );
}

/** A job in a list: its name, title, one status or reason, what it cost, who, and since when. */
export const JobRow = memo(function JobRow({
  job,
  doing,
  action,
  quiet = false,
}: {
  job: JobView;
  /** What it does now, while it runs. */
  doing?: Doing | undefined;
  action?: ReactNode;
  /** The reason stands above the list already. */
  quiet?: boolean;
}) {
  const ended = job.endedAt !== null;
  const { label, tone } = statusOf(job);
  const note = ended
    ? job.state === "failed" && job.cause
      ? causeWords(job.cause)
      : null
    : job.openRequests > 0
      ? "Waits for a person’s answer"
      : (job.wait?.text ?? null);
  const running = !ended && !note && job.startedAt;
  return (
    <li className="flex items-center border-b last:border-b-0">
      <Link
        data-row
        to="/jobs/$jobId"
        params={{ jobId: job.id }}
        className="grid min-h-11 min-w-0 flex-1 grid-cols-[1rem_minmax(0,1fr)_auto] items-center gap-x-3 px-4 py-1.5 hover:bg-muted/60 focus-visible:bg-muted/60 focus-inset max-md:py-2.5 md:grid-cols-[1rem_4rem_minmax(0,1fr)_auto] md:px-5"
      >
        <StateIcon
          state={job.state}
          className={cn("size-3.5! max-md:mt-0.5 max-md:self-start", ended && toneText[tone])}
        />
        <span className="truncate font-mono text-xs text-muted-foreground max-md:hidden">
          {job.name}
        </span>
        <span className="flex min-w-0 gap-x-3 max-md:flex-col max-md:gap-y-0.5 md:items-baseline">
          <span className="flex min-w-0 items-center gap-1.5 md:shrink-[0.2]">
            {!ended && job.priority === "urgent" && (
              <ArrowUp className="size-3.5 shrink-0" aria-label="Urgent" />
            )}
            {!ended && job.priority === "low" && (
              <ArrowDown
                className="size-3.5 shrink-0 text-muted-foreground"
                aria-label="Low priority"
              />
            )}
            <span
              className="min-w-0 font-medium max-md:line-clamp-2 md:truncate"
              title={visibleText(job.title)}
            >
              {visibleText(job.title)}
            </span>
          </span>
          <span className="flex min-w-0 items-baseline gap-1.5 text-xs text-muted-foreground md:flex-1">
            <span className="shrink-0 font-mono md:hidden">{job.name}</span>
            {doing && !note ? (
              <Now doing={doing} />
            ) : (
              note && !quiet && <span className="min-w-0 truncate">{note}</span>
            )}
          </span>
        </span>
        <span className="flex items-center gap-4 max-md:flex-col max-md:items-end max-md:gap-0.5">
          {ended && <span className={cn("text-xs font-medium", toneText[tone])}>{label}</span>}
          {doing?.plan && !note && (
            <span
              className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums"
              title="Steps of its plan"
            >
              <span
                className="h-1 w-12 overflow-hidden rounded-full bg-muted max-md:hidden"
                aria-hidden
              >
                <span
                  className="block h-full bg-ring"
                  style={{ width: `${(doing.plan.done / doing.plan.of) * 100}%` }}
                />
              </span>
              {doing.plan.done}/{doing.plan.of}
            </span>
          )}
          <span className="w-14 text-right text-xs text-muted-foreground tabular-nums max-lg:hidden">
            {(job.usage.costMicroUsd ?? 0) > 0 && cost(job.usage.costMicroUsd)}
          </span>
          <span className="w-28 truncate text-xs text-muted-foreground max-xl:hidden">
            {job.profile?.name}
          </span>
          <span className="max-lg:hidden">
            {job.requestedBy ? (
              <Avatar name={job.requestedBy.name} />
            ) : (
              <span className="block size-5" />
            )}
          </span>
          <span className="min-w-12 text-right">
            {running ? (
              <Ticking since={job.startedAt!} />
            ) : (
              <Time at={job.endedAt ?? job.wait?.since ?? job.createdAt} className="text-xs" />
            )}
          </span>
        </span>
      </Link>
      {action && <span className="shrink-0 pr-4 md:pr-5">{action}</span>}
    </li>
  );
});
