import { API, type JobDetail } from "@lictory/shift-contracts/api";
import { Download, SquareArrowOutUpRight, Terminal } from "lucide-react";
import { useState } from "react";
import { useProjects } from "../lib/queries.ts";
import { webLink } from "../lib/format.ts";
import { Button, buttonClass, type ButtonProps } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { CopyText } from "../ui/rows.tsx";

/** A branch name goes into a shell. Git allows characters there that a shell would run. */
const quoted = (name: string) =>
  /^[\w./-]+$/.test(name) ? name : `'${name.replaceAll("'", "'\\''")}'`;

/** What of this job a person can have on their own machine. A branch only where they can fetch it. */
export const takes = ({ change }: JobDetail, origin: string | undefined) =>
  !origin || change.state === "none" || !change.headSha
    ? null
    : change.branch && change.publishedHeadSha && webLink(origin)
      ? "branch"
      : "patch";
export const canCheckOut = (job: JobDetail, origin: string | undefined) =>
  takes(job, origin) === "branch";

const Patch = ({
  id,
  look,
}: {
  id: string;
  look?: [ButtonProps["variant"], ButtonProps["size"]];
}) => (
  <a
    href={`${API}/jobs/${encodeURIComponent(id)}/patch`}
    download
    className={buttonClass(look?.[0], look?.[1])}
  >
    <Download aria-hidden />
    Download patch
  </a>
);

/** The change on the person's own machine, and the way back to the agent. */
export function CheckOut({ job, onClose }: { job: JobDetail; onClose: () => void }) {
  const { branch, number } = job.change;
  const url = webLink(job.change.url);
  return (
    <Dialog open onClose={onClose} title={`Check out ${job.name}`}>
      <div className="space-y-4">
        <Command does="In your own clone">
          {`git fetch origin ${quoted(branch!)} && git switch ${quoted(branch!)}`}
        </Command>
        <div className="flex flex-wrap gap-2">
          <Patch id={job.id} />
          {url && (
            <a href={url} target="_blank" rel="noopener noreferrer" className={buttonClass()}>
              <SquareArrowOutUpRight aria-hidden />
              Open pull request{number ? ` #${number}` : ""}
            </a>
          )}
        </div>
        <div className="space-y-4 border-t pt-4">
          <Command does="Push your commits and let the agent go on">
            {`lictory-shift handoff ${job.name} "What you changed"`}
          </Command>
          <p className="text-xs text-muted-foreground">
            This needs Shift&rsquo;s{" "}
            <a href="/cli" download="lictory-shift" className="text-foreground underline">
              command line
            </a>{" "}
            and Node.js.
          </p>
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

export function TakeAlong({
  job,
  main = false,
  size,
}: {
  job: JobDetail;
  main?: boolean;
  size?: "sm";
}) {
  const [open, setOpen] = useState(false);
  const what = takes(job, useProjects().byId(job.projectId)?.repository.cloneUrl);
  const variant = main ? "primary" : "secondary";
  if (!what) return null;
  if (what === "patch") return <Patch id={job.id} look={[variant, size]} />;
  return (
    <>
      <Button {...(size && { size })} variant={variant} onClick={() => setOpen(true)}>
        <Terminal aria-hidden />
        Check out
      </Button>
      {open && <CheckOut job={job} onClose={() => setOpen(false)} />}
    </>
  );
}
