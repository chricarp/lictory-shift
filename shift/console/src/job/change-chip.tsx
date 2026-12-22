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
} from "lucide-react";
import type { Tone } from "../lib/labels.ts";
import { Chip } from "../ui/bits.tsx";

type Change = JobView["change"];
/** The one thing to know about a change now. Null when there is none. */
export function changeSummary(
  change: Change,
): { label: string; tone: Tone; icon: typeof GitMerge } | null {
  switch (change.state) {
    case "none":
      return null;
    case "pushed":
      return { label: "Branch pushed", tone: "neutral", icon: GitBranch };
    case "merging":
      return { label: "Merging", tone: "info", icon: GitMerge };
    case "merged":
      return { label: "Merged", tone: "merged", icon: GitMerge };
    case "closed":
      return { label: "Closed", tone: "neutral", icon: GitPullRequestClosed };
    case "open":
      if (change.checks === "failed")
        return { label: "Checks failed", tone: "danger", icon: CircleAlert };
      if (change.review === "changes_requested")
        return { label: "Changes requested", tone: "danger", icon: CircleAlert };
      if (change.checks === "pending")
        return { label: "Checks pending", tone: "neutral", icon: Clock };
      if (change.problem) return { label: "Merge issue", tone: "attention", icon: GitPullRequest };
      if (!change.headSha) return { label: "Blocked", tone: "attention", icon: GitPullRequest };
      if (!change.blockers.length)
        return { label: "Ready to merge", tone: "success", icon: CircleCheck };
      if (change.review === "none") return { label: "Needs review", tone: "attention", icon: Hand };
      return { label: "Blocked", tone: "attention", icon: GitPullRequest };
  }
}
export function ChangeChip({ change }: { change: Change }) {
  const summary = changeSummary(change);
  if (!summary) return null;
  const Icon = summary.icon;
  return (
    <Chip tone={summary.tone} icon={<Icon aria-hidden />}>
      {summary.label}
    </Chip>
  );
}
