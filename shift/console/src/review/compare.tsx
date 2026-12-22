import { jobMachine } from "@lictory/shift-contracts";
import type { JobDetail } from "@lictory/shift-contracts/api";
import { useQueries } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CircleAlert, CircleCheck, CircleDashed, CircleMinus } from "lucide-react";
import { useState } from "react";
import { keep } from "../job/steps.ts";
import { api, read } from "../lib/api.ts";
import { cn } from "../lib/cn.ts";
import { cost, duration, plural, visibleText } from "../lib/format.ts";
import { jobStateLabel, jobStateTone } from "../lib/labels.ts";
import { useProjects } from "../lib/queries.ts";
import { Chip, useNow } from "../ui/bits.tsx";
import { Button, buttonClass } from "../ui/button.tsx";
import { Confirm } from "../ui/dialog.tsx";
import { localEvidence, type Local, type Ran } from "./evidence.ts";
import { Lines } from "./files.tsx";

const mark: Record<Ran["result"], React.ReactNode> = {
  passed: <CircleCheck className="text-success" aria-label="Passed" />,
  failed: <CircleAlert className="text-destructive" aria-label="Failed" />,
  running: <CircleDashed className="text-muted-foreground" aria-label="Running" />,
  unclear: <CircleMinus className="text-muted-foreground" aria-label="Unclear" />,
};
/** The end of a log is where an agent proves its work. */
const NEWEST = 500;

/** The same task done by several agents: what each made of it, and which one to keep. */
export function Compare({ job }: { job: JobDetail }) {
  const { may } = useProjects();
  const [asked, setAsked] = useState<JobDetail["peers"][number] | null>(null);
  const undecided = !job.peers.some((p) => p.choice);
  const live = job.peers.some((p) => p.startedAt && !p.endedAt);
  const now = useNow(live, 5000);
  const proofs = useQueries({
    queries: job.peers.map((p) => ({
      // Under the job's own key, so it is read again when that job changes.
      queryKey: ["job", p.id, "proof"],
      queryFn: async ({ signal }: { signal: AbortSignal }): Promise<Local> => {
        const { events } = await read(
          api.jobs[":id"].events.$get(
            { param: { id: p.id }, query: { limit: String(NEWEST) } },
            { init: { signal } },
          ),
        );
        return localEvidence(events);
      },
    })),
  });
  return (
    <div className="h-full overflow-y-auto">
      <ul
        className={cn(
          "mx-auto grid max-w-5xl gap-4 p-4 md:p-6",
          job.peers.length > 2 ? "lg:grid-cols-3" : "md:grid-cols-2",
        )}
      >
        {job.peers.map((p, i) => {
          const local = proofs[i]?.data;
          const failedToLoad = proofs[i]?.isError;
          return (
            <li
              key={p.id}
              className={cn(
                "flex flex-col rounded-xl bg-card shadow-edge",
                p.choice === "dropped" && "opacity-65",
              )}
            >
              <div className="flex min-h-11 items-center gap-2 border-b px-4">
                <h2 className="min-w-0 flex-1 truncate font-semibold">{visibleText(p.agent)}</h2>
                {p.choice ? (
                  <Chip tone={p.choice === "kept" ? "success" : "neutral"}>
                    {p.choice === "kept" ? "Kept" : "Not kept"}
                  </Chip>
                ) : (
                  <Chip tone={jobStateTone[p.state]}>{jobStateLabel[p.state]}</Chip>
                )}
              </div>
              <dl className="grid flex-1 grid-cols-[4.5rem_minmax(0,1fr)] content-start gap-x-3 gap-y-2 px-4 py-3 [&_dt]:text-muted-foreground">
                <dt>Change</dt>
                <dd className="flex gap-2">
                  {p.files ? (
                    <>
                      {plural(p.files, "file")}
                      <Lines added={p.additions} deleted={p.deletions} />
                    </>
                  ) : (
                    "None"
                  )}
                </dd>
                <dt>It ran</dt>
                <dd>
                  {!local ? (
                    failedToLoad ? (
                      "Did not load"
                    ) : (
                      "…"
                    )
                  ) : local.after.length ? (
                    <ul className="space-y-1">
                      {local.after.map((r) => (
                        <li
                          key={r.command}
                          className="flex items-center gap-1.5 [&>svg]:size-4 [&>svg]:shrink-0"
                        >
                          {mark[r.result]}
                          <span
                            className="min-w-0 truncate font-mono text-xs"
                            title={visibleText(r.command)}
                          >
                            {visibleText(r.command.split("\n")[0]!)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    "Nothing after its last edit"
                  )}
                </dd>
                <dt>Cost</dt>
                <dd className="tabular-nums">{cost(p.costMicroUsd)}</dd>
                <dt>Time</dt>
                <dd className="tabular-nums">
                  {p.startedAt
                    ? duration((p.endedAt ? Date.parse(p.endedAt) : now) - Date.parse(p.startedAt))
                    : "Not started"}
                </dd>
              </dl>
              <div className="flex gap-2 border-t px-4 py-3">
                <Link
                  to="/jobs/$jobId"
                  params={{ jobId: p.id }}
                  search={{ view: "review" }}
                  aria-label={`Review the result of ${p.agent}`}
                  className={buttonClass("secondary", "md", "flex-1")}
                >
                  Review
                </Link>
                {undecided &&
                  may(job.projectId, "steerJob") &&
                  !jobMachine.allows(p.state, "retry") && (
                    <Button
                      variant="solid"
                      className="flex-1"
                      aria-label={`Keep the result of ${p.agent}`}
                      onClick={() => setAsked(p)}
                    >
                      Keep
                    </Button>
                  )}
              </div>
            </li>
          );
        })}
      </ul>
      <KeepConfirm job={job} peer={asked} onClose={() => setAsked(null)} />
    </div>
  );
}

export const KeepConfirm = ({
  job,
  peer,
  onClose,
}: {
  job: JobDetail;
  peer: JobDetail["peers"][number] | null;
  onClose: () => void;
}) => {
  const working = job.peers.filter(
    (p) => p.id !== peer?.id && jobMachine.allows(p.state, "cancel"),
  ).length;
  return (
    <Confirm
      open={peer !== null}
      onClose={onClose}
      title={`Keep the result of ${peer?.agent ?? ""}?`}
      action="Keep"
      danger={false}
      run={() => keep(peer!.id)}
    >
      Only {peer?.name} gets a pull request.
      {working > 0 && ` ${plural(working, "other agent")} still working will stop.`} This cannot be
      undone.
    </Confirm>
  );
};
