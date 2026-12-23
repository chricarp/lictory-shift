import type { JobState } from "@lictory/shift-contracts";
import { CircleCheck, CircleDashed, CirclePause, CircleSlash, CircleX, Hand } from "lucide-react";
import { cn } from "../lib/cn.ts";
import { jobStateLabel, jobStateTone, type Tone } from "../lib/labels.ts";
import { Chip } from "../ui/bits.tsx";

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
const icons = {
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
  state,
  tone = jobStateTone[state],
  className,
}: {
  state: JobState;
  /** Where what became of its change says more. */
  tone?: Tone;
  className?: string;
}) {
  const Icon = icons[state];
  return (
    <span
      role="img"
      aria-label={jobStateLabel[state]}
      title={jobStateLabel[state]}
      className={cn("inline-grid size-4 shrink-0 place-items-center", toneText[tone], className)}
    >
      <Icon className="size-full" />
    </span>
  );
}
export function StateChip({ state }: { state: JobState }) {
  const Icon = icons[state];
  return (
    <Chip tone={jobStateTone[state]} icon={<Icon aria-hidden />}>
      {jobStateLabel[state]}
    </Chip>
  );
}
