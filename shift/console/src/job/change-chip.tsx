import type { JobView } from "@lictory/shift-contracts/api";
import {
  CircleAlert,
  CircleCheck,
  Clock,
  GitBranch,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  Hand,
  Scale,
} from "lucide-react";
import { changeStatus, statusOf } from "../review/standing.ts";
import { Chip } from "../ui/bits.tsx";
import { StateChip } from "./state-icon.tsx";

function iconOf({ state, checks, review, blockers }: JobView["change"], tone: string) {
  if (tone === "danger") return CircleAlert;
  if (state === "merged" || state === "merging") return GitMerge;
  if (state === "closed") return GitPullRequestClosed;
  if (state === "pushed") return GitBranch;
  if (checks === "pending") return Clock;
  if (!blockers.length) return CircleCheck;
  return review === "none" ? Hand : GitPullRequest;
}
/** The one thing to know about a change now. */
export function ChangeChip({ change }: { change: JobView["change"] }) {
  const status = changeStatus(change);
  if (!status) return null;
  const Icon = iconOf(change, status.tone);
  return (
    <Chip tone={status.tone} icon={<Icon aria-hidden />}>
      {status.label}
    </Chip>
  );
}
/** The one status of a job: how it runs, and after that what became of its change. */
export function StatusChip({ job }: { job: JobView }) {
  const { label, tone } = statusOf(job);
  if (label === changeStatus(job.change)?.label) return <ChangeChip change={job.change} />;
  if (job.state === "completed" && job.group && job.group.choice !== "kept")
    return (
      <Chip tone={tone} icon={<Scale aria-hidden />}>
        {label}
      </Chip>
    );
  return job.openRequests > 0 ? (
    <Chip tone={tone} icon={<Hand aria-hidden />}>
      {label}
    </Chip>
  ) : (
    <StateChip state={job.state} />
  );
}
