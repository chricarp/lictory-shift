import type { JobDetail } from "@lictory/shift-contracts/api";
import {
  Check,
  Ellipsis,
  ExternalLink,
  GitMerge,
  RotateCw,
  ShieldAlert,
  Undo2,
} from "lucide-react";
import { useState } from "react";
import { decide } from "../job/steps.ts";
import { api, read } from "../lib/api.ts";
import { visibleText } from "../lib/format.ts";
import { refreshJob, useProjects } from "../lib/queries.ts";
import { Button, IconButton } from "../ui/button.tsx";
import { Confirm } from "../ui/dialog.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { Field, TextArea } from "../ui/form.tsx";
import { Menu, MenuItem } from "../ui/menu.tsx";
import { toast } from "../ui/toast.tsx";

export const short = (sha: string | null) => sha?.slice(0, 7) ?? "";
const may = (job: JobDetail, decision: string) => job.steps.includes(decision);
export const methodLabel = { merge: "Merge commit", squash: "Squash", rebase: "Rebase" };

export function MergeButton({ job }: { job: JobDetail }) {
  const project = useProjects().byId(job.projectId);
  const { change } = job;
  // The commit the person looked at. A newer one closes the question instead of slipping into it.
  const [asked, setAsked] = useState<string | null>(null);
  if (!may(job, "merge") || !change.headSha) return null;
  const facts = [
    ["Repository", project?.repository.fullName],
    ["Into", job.baseBranch],
    ["From", change.branch],
    ["Pull request", change.number && `#${change.number}`],
    ["Commit", short(asked)],
    ["Method", project && methodLabel[project.policy.mergeMethod]],
  ] as const;
  return (
    <>
      <Button variant="primary" onClick={() => setAsked(change.headSha)}>
        <GitMerge aria-hidden />
        Merge
      </Button>
      <Confirm
        open={asked !== null && asked === change.headSha}
        onClose={() => setAsked(null)}
        title={`Merge ${job.name}?`}
        action="Merge"
        danger={false}
        run={async () => {
          await read(
            api.jobs[":id"].merge.$post({ param: { id: job.id }, json: { headSha: asked! } }),
          );
          await refreshJob(job.id);
        }}
      >
        <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
          {facts.map(
            ([name, value]) =>
              value && (
                <div key={name} className="contents">
                  <dt>{name}</dt>
                  <dd className="wrap-anywhere text-foreground">{visibleText(value)}</dd>
                </div>
              ),
          )}
        </dl>
        {change.warnings?.map((w) => (
          <p key={w} className="mt-3 text-warning">
            {visibleText(w)}
          </p>
        ))}
      </Confirm>
    </>
  );
}

export function ApproveButton({ job, main = false }: { job: JobDetail; main?: boolean }) {
  const { headSha } = job.change;
  if (!may(job, "approve") || !headSha) return null;
  return (
    <Button
      variant={main ? "primary" : "secondary"}
      title={`Approve commit ${short(headSha)}`}
      onClick={() => decide(job.id, "approve", headSha)}
    >
      <Check aria-hidden />
      Approve
    </Button>
  );
}

/** What a person seldom decides: taking an approval back, and about the reviewing agent. */
export function MoreDecisions({ job }: { job: JobDetail }) {
  const [why, setWhy] = useState<string | null>(null);
  const { headSha } = job.change;
  const [withdraw, again, override] = (
    ["withdraw-approval", "rerun-review", "override-review"] as const
  ).map((d) => may(job, d));
  if (!headSha || !(withdraw || again || override)) return null;
  return (
    <>
      <Menu
        trigger={
          <IconButton label="More decisions">
            <Ellipsis aria-hidden />
          </IconButton>
        }
      >
        {withdraw && (
          <MenuItem
            icon={<Undo2 aria-hidden />}
            onSelect={() => decide(job.id, "withdraw-approval", headSha)}
          >
            Withdraw approval
          </MenuItem>
        )}
        {again && (
          <MenuItem
            icon={<RotateCw aria-hidden />}
            onSelect={() => decide(job.id, "rerun-review", headSha)}
          >
            Run agent review again
          </MenuItem>
        )}
        {override && (
          <MenuItem icon={<ShieldAlert aria-hidden />} onSelect={() => setWhy("")}>
            Override agent review
          </MenuItem>
        )}
      </Menu>
      {why !== null && (
        <FormDialog
          title="Override agent review"
          action="Override"
          ready={Boolean(why.trim())}
          onClose={() => setWhy(null)}
          run={async () => {
            await read(
              api.jobs[":id"]["override-review"].$post({
                param: { id: job.id },
                json: { headSha, reason: why.trim() },
              }),
            );
            await refreshJob(job.id);
            setWhy(null);
            toast("Review overridden");
          }}
        >
          <Field label="Reason" hint="Kept in the audit log.">
            {(wiring) => (
              <TextArea
                wiring={wiring}
                value={why}
                maxLength={2000}
                onChange={(e) => setWhy(e.target.value)}
              />
            )}
          </Field>
        </FormDialog>
      )}
    </>
  );
}

export const HostLink = ({ href, children }: { href: string; children: React.ReactNode }) => (
  <a
    href={href}
    target="_blank"
    rel="noopener noreferrer"
    className="inline-flex items-center gap-1 rounded-sm font-medium hover:underline"
  >
    {children}
    <ExternalLink className="size-3 text-muted-foreground" aria-label="opens the code host" />
  </a>
);
