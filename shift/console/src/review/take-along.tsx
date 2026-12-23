import { API, type JobDetail } from "@lictory/shift-contracts/api";
import { Download, SquareArrowOutUpRight, Terminal } from "lucide-react";
import { useState } from "react";
import { useProjects } from "../lib/queries.ts";
import { webLink } from "../lib/format.ts";
import { Button, buttonClass } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { CopyText } from "../ui/rows.tsx";

/** A branch name goes into a shell. Git allows characters there that a shell would run. */
const quoted = (name: string) =>
  /^[\w./-]+$/.test(name) ? name : `'${name.replaceAll("'", "'\\''")}'`;

/** Whether there is something of this job to have on a machine of one's own. */
export const canCheckOut = ({ change }: JobDetail, origin: string | undefined) =>
  !!origin &&
  origin !== "http://localhost:4801/sample/greet.git" &&
  Boolean(change.branch) &&
  change.state !== "none" &&
  change.publishedHeadSha !== null;

/** The change on the person's own machine, and the way back to the agent. */
export function CheckOut({ job, onClose }: { job: JobDetail; onClose: () => void }) {
  const { branch, number } = job.change;
  const url = webLink(job.change.url);
  return (
    <Dialog open onClose={onClose} title={`Check out ${job.name}`}>
      <div className="space-y-4">
        <Command does="Continue in your own clone">{`lictory-shift checkout ${job.name}`}</Command>
        <Command does="Push your commits and let the agent go on">
          {`lictory-shift handoff ${job.name} "What you changed"`}
        </Command>
        <Command does="Or with Git alone">
          {`git fetch origin ${quoted(branch!)} && git switch ${quoted(branch!)}`}
        </Command>
        <div className="flex flex-wrap gap-2">
          <a
            href={`${API}/jobs/${encodeURIComponent(job.id)}/patch`}
            download
            className={buttonClass()}
          >
            <Download aria-hidden />
            Download patch
          </a>
          {url && (
            <a href={url} target="_blank" rel="noopener noreferrer" className={buttonClass()}>
              <SquareArrowOutUpRight aria-hidden />
              Open pull request{number ? ` #${number}` : ""}
            </a>
          )}
        </div>
      </div>
    </Dialog>
  );
}
const Command = ({ does, children }: { does: string; children: string }) => (
  <div>
    <p className="mb-1.5 font-medium">{does}</p>
    <CopyText text={children} label={`Copy: ${does}`} />
  </div>
);

export function TakeAlong({ job, main = false }: { job: JobDetail; main?: boolean }) {
  const [open, setOpen] = useState(false);
  if (!canCheckOut(job, useProjects().byId(job.projectId)?.repository.cloneUrl)) return null;
  return (
    <>
      <Button
        size={main ? "md" : "sm"}
        variant={main ? "primary" : "secondary"}
        onClick={() => setOpen(true)}
      >
        <Terminal aria-hidden />
        Check out
      </Button>
      {open && <CheckOut job={job} onClose={() => setOpen(false)} />}
    </>
  );
}
