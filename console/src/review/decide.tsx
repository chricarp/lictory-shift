import type { ChangeDecision, JobDetail } from "@lictory/shift-contracts/api";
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
import { visibleText, webLink } from "../lib/format.ts";
import { refreshJob, useProjects } from "../lib/queries.ts";
import { Button, IconButton } from "../ui/button.tsx";
import { Confirm } from "../ui/dialog.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { Field, TextArea } from "../ui/form.tsx";
import { Menu, MenuItem } from "../ui/menu.tsx";
import { toast } from "../ui/toast.tsx";
import { openOf } from "./standing.ts";

export const short = (sha: string | null) => sha?.slice(0, 7) ?? "";
const may = (job: JobDetail, decision: ChangeDecision) => job.change.decisions?.includes(decision);
const methodLabel = { merge: "Merge commit", squash: "Squash", rebase: "Rebase" };

/** What goes where, on one line. */
export function Facts({ job }: { job: JobDetail }) {
  const project = useProjects().byId(job.projectId);
  const { change } = job;
  const url = webLink(change.url);
  return (
    <p className="min-w-0 font-mono text-xs leading-5 wrap-anywhere text-muted-foreground">
      <span className="text-foreground">{short(change.headSha)}</span>{" "}
      {visibleText(change.branch ?? "")} → {visibleText(job.baseBranch)}
      {project && ` · ${project.repository.fullName}`}
      {project && change.state === "open" && ` · ${methodLabel[project.policy.mergeMethod]}`}
      {url && change.number && (
        <>
          {" · "}
          <HostLink href={url}>#{change.number}</HostLink>
          {job.source.kind === "pull" && " made by people"}
        </>
      )}
    </p>
  );
}

type Look = { job: JobDetail; main?: boolean; size?: "sm" };
export function MergeButton({ job, main = true, size }: Look) {
  const { change } = job;
  const open = openOf(job);
  // The commit the person looked at. A newer one closes the question instead of slipping into it.
  const [asked, setAsked] = useState<string | null>(null);
  if (!may(job, "merge") || !change.headSha) return null;
  return (
    <>
      <Button
        variant={main ? "decide" : "secondary"}
        {...(size && { size })}
        onClick={() => setAsked(change.headSha)}
      >
        <GitMerge aria-hidden />
        Merge
      </Button>
      <Confirm
        open={asked !== null && asked === change.headSha}
        onClose={() => setAsked(null)}
        title={`Merge ${job.name}?`}
        action="Merge"
        variant="decide"
        run={async () => {
          await read(
            api.jobs[":id"].merge.$post({ param: { id: job.id }, json: { headSha: asked! } }),
          );
          await refreshJob(job.id);
        }}
      >
        <Facts job={job} />
        {open.length > 0 && (
          <>
            <h3 className="mt-3 font-semibold text-foreground">Open</h3>
            <ul className="mt-1 list-disc space-y-0.5 pl-4 text-foreground">
              {open.map((one) => (
                <li key={one} className="wrap-anywhere">
                  {visibleText(one)}
                </li>
              ))}
            </ul>
          </>
        )}
      </Confirm>
    </>
  );
}

export function ApproveButton({ job, main = false, size }: Look) {
  const { headSha } = job.change;
  if (!may(job, "approve") || !headSha) return null;
  return (
    <Button
      variant={main ? "decide" : "secondary"}
      {...(size && { size })}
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
