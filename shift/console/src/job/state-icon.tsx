import type { JobState } from "@lictory/shift-contracts";
import type { JobView } from "@lictory/shift-contracts/api";
import { CircleCheck, CircleDashed, CirclePause, CircleSlash, CircleX, Hand } from "lucide-react";
import { cn } from "../lib/cn.ts";
import type { Tone } from "../lib/labels.ts";
import { statusOf } from "../review/standing.ts";

export const toneText: Record<Tone, string> = {
  neutral: "text-muted-foreground",
  info: "text-ring",
  attention: "text-warning",
  success: "text-success",
  danger: "text-destructive",
  merged: "text-merged",
};
/** An open ring that turns while the agent works. */
export const Working = ({ className }: { className?: string }) => (
  <svg
    viewBox="0 0 24 24"
    className={cn("animate-[spin_1.6s_linear_infinite]", className)}
    fill="none"
    stroke="currentColor"
    strokeWidth="2.5"
    strokeLinecap="round"
    aria-hidden="true"
  >
    <circle cx="12" cy="12" r="9.5" opacity="0.25" />
    <path d="M12 2.5a9.5 9.5 0 0 1 9.5 9.5" />
  </svg>
);
export const stateIcons = {
  queued: CircleDashed,
  held: CirclePause,
  assigned: Working,
  running: Working,
  waiting: Hand,
  completed: CircleCheck,
  failed: CircleX,
  canceled: CircleSlash,
} satisfies Record<JobState, unknown>;

export function StateIcon({
  job,
  said = false,
  className,
}: {
  job: JobView;
  /** The status stands beside it in words. */
  said?: boolean;
  className?: string;
}) {
  const { label, tone } = statusOf(job);
  const Icon = stateIcons[job.state];
  return (
    <span
      {...(said ? { "aria-hidden": true } : { role: "img", "aria-label": label })}
      title={label}
      className={cn("inline-grid size-4 shrink-0 place-items-center", toneText[tone], className)}
    >
      <Icon className="size-full" />
    </span>
  );
}
