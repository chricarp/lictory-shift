import type { JobDetail } from "@lictory/shift-contracts/api";
import {
  CircleAlert,
  CircleCheck,
  Clock,
  ExternalLink,
  GitBranch,
  GitMerge,
  Minus,
} from "lucide-react";
import { useState } from "react";
import { api, read } from "../lib/api.ts";
import { visibleText, webLink } from "../lib/format.ts";
import { refreshJob } from "../lib/queries.ts";
import { CopyButton } from "../ui/bits.tsx";
import { Button } from "../ui/button.tsx";
import { Confirm } from "../ui/dialog.tsx";
import { act } from "../ui/toast.tsx";
import { ChangeChip } from "./change-chip.tsx";

const checks = {
  none: { label: "No checks", icon: Minus, className: "text-muted-foreground" },
  pending: { label: "Checks pending", icon: Clock, className: "text-muted-foreground" },
  passed: { label: "Checks passed", icon: CircleCheck, className: "text-success" },
  failed: { label: "Checks failed", icon: CircleAlert, className: "text-destructive" },
};
const reviews = {
  none: { label: "No review", icon: Minus, className: "text-muted-foreground" },
  approved: { label: "Approved", icon: CircleCheck, className: "text-success" },
  changes_requested: {
    label: "Changes requested",
    icon: CircleAlert,
    className: "text-destructive",
  },
};

/** What the job delivers, what proves it, and the merge. */
export function ChangePanel({ job }: { job: JobDetail }) {
  const { change } = job;
  const [asking, setAsking] = useState(false);
  if (change.state === "none") return <p className="text-muted-foreground">No change yet.</p>;
  const headSha = change.headSha;
  const settled = change.state === "merged" || change.state === "closed";
  const mayMerge = job.steps.includes("merge");
  const url = webLink(change.url);
  const approve = () =>
    act(
      () =>
        read(api.jobs[":id"].approve.$post({ param: { id: job.id }, json: { headSha: headSha! } })),
      "Approved",
    ).then(() => refreshJob(job.id));
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <ChangeChip change={change} />
        {url && (
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 rounded-sm font-medium hover:underline"
          >
            {change.number ? `#${change.number}` : "Open"}
            <ExternalLink
              className="size-3 text-muted-foreground"
              aria-label="opens the code host"
            />
          </a>
        )}
        {headSha && (
          <span className="ml-auto font-mono text-xs text-muted-foreground" title={headSha}>
            {headSha.slice(0, 7)}
          </span>
        )}
      </div>
      {change.branch && (
        <div className="-mt-1.5 flex items-center gap-1.5 text-muted-foreground">
          <GitBranch className="size-3.5 shrink-0" aria-hidden />
          <span
            className="min-w-0 flex-1 truncate font-mono text-xs"
            title={visibleText(change.branch)}
          >
            {visibleText(change.branch)}
          </span>
          <CopyButton text={visibleText(change.branch)} label="Copy branch" />
        </div>
      )}
      {!settled && change.state !== "pushed" && (
        <ul className="space-y-1.5">
          {[checks[change.checks], reviews[change.review]].map(
            ({ label, icon: Icon, className }) => (
              <li key={label} className="flex items-center gap-2">
                <Icon className={`size-3.5 shrink-0 ${className}`} aria-hidden />
                {label}
              </li>
            ),
          )}
        </ul>
      )}
      {change.blockers.length > 0 && (
        <div className="rounded-lg bg-muted px-3 py-2">
          <p className="text-xs font-semibold">Before it can merge</p>
          <ul className="mt-1 space-y-1 text-muted-foreground">
            {change.blockers.map((b) => (
              <li key={b} className="break-words">
                {visibleText(b)}
              </li>
            ))}
          </ul>
        </div>
      )}
      {change.problem && (
        <p className="flex gap-2 text-destructive">
          <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span className="min-w-0 break-words">{visibleText(change.problem)}</span>
        </p>
      )}
      {mayMerge && headSha && (
        <div className="flex gap-2">
          <Button
            variant="primary"
            className="flex-1"
            disabled={change.blockers.length > 0}
            onClick={() => setAsking(true)}
          >
            <GitMerge aria-hidden />
            Merge
          </Button>
          {job.steps.includes("approve") && change.review !== "approved" && (
            <Button className="flex-1" onClick={approve}>
              Approve
            </Button>
          )}
        </div>
      )}
      <Confirm
        open={asking && mayMerge && !change.blockers.length}
        onClose={() => setAsking(false)}
        title={`Merge ${job.name}?`}
        action="Merge"
        danger={false}
        run={async () => {
          await read(
            api.jobs[":id"].merge.$post({ param: { id: job.id }, json: { headSha: headSha! } }),
          );
          await refreshJob(job.id);
        }}
      >
        Commit <span className="font-mono text-xs">{headSha?.slice(0, 7)}</span> of{" "}
        {change.number ? `pull request #${change.number}` : "this change"}.
      </Confirm>
    </div>
  );
}
