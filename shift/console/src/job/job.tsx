import type { JobDetail } from "@lictory/shift-contracts/api";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import {
  CirclePause,
  CirclePlay,
  CircleSlash,
  CircleStop,
  Ellipsis,
  Link2,
  PanelRight,
  RotateCw,
  SquareArrowOutUpRight,
} from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { api, Failure, read } from "../lib/api.ts";
import { visibleText, webLink, cost, count, duration, fullTime } from "../lib/format.ts";
import { createJobLog } from "../lib/job-log.ts";
import {
  attemptReasonLabel,
  attemptStateLabel,
  priorityLabel,
  sourceLabel,
  type AttemptReason,
} from "../lib/labels.ts";
import { queries, useProjects, watchJob } from "../lib/queries.ts";
import { BackLink, Page, PageLoading } from "../shell/page.tsx";
import { Avatar, Time, useNow } from "../ui/bits.tsx";
import { IconButton } from "../ui/button.tsx";
import { Confirm, Dialog } from "../ui/dialog.tsx";
import { Menu, MenuItem, MenuLine } from "../ui/menu.tsx";
import { Failed } from "../ui/states.tsx";
import { copy } from "../ui/toast.tsx";
import { ChangeChip } from "./change-chip.tsx";
import { ChangePanel } from "./change-panel.tsx";
import { Composer } from "./composer.tsx";
import { StateChip } from "./state-icon.tsx";
import { takeStep } from "./steps.ts";
import { Transcript } from "./transcript.tsx";
import { openWorkspace } from "./workspace.ts";

const route = getRouteApi("/jobs/$jobId");

export function JobPage() {
  const { jobId } = route.useParams();
  const { data: job, error, refetch } = useQuery(queries.job(jobId));
  if (!job || (error instanceof Failure && ["not_found", "forbidden"].includes(error.kind)))
    return error ? (
      <Page title="Job" back={<BackLink to="/" label="Back to work" />}>
        <Failed error={error} retry={refetch} />
      </Page>
    ) : (
      <PageLoading />
    );
  return <Job key={job.id} job={job} />;
}

function Job({ job }: { job: JobDetail }) {
  const id = job.id;
  const log = useMemo(
    () =>
      createJobLog(({ after, before, limit }) =>
        read(
          api.jobs[":id"].events.$get({
            param: { id },
            query: {
              limit: String(limit),
              ...(after !== undefined && { after: String(after) }),
              ...(before !== undefined && { before: String(before) }),
            },
          }),
        ).then((r) => r.events),
      ),
    [id],
  );
  useEffect(() => {
    void log.refresh();
    return watchJob(id, () => void log.refresh());
  }, [id, log]);
  const { data: requests } = useQuery(queries.requests(id));
  const [details, setDetails] = useState(false);
  // While something may still happen the last group of steps stays open.
  const live = job.endedAt === null && job.startedAt !== null;
  return (
    <Page
      title={`${job.name} ${visibleText(job.title)}`}
      scroll={false}
      back={<BackLink to="/" label="Back to work" />}
      heading={
        <span className="flex min-w-0 items-center gap-2.5">
          <span className="shrink-0 font-mono text-xs font-normal text-muted-foreground max-sm:hidden">
            {job.name}
          </span>
          <span className="min-w-0 truncate" title={visibleText(job.title)}>
            {visibleText(job.title)}
          </span>
        </span>
      }
      actions={
        <>
          <Elapsed job={job} />
          <StateChip state={job.state} />
          <JobMenu key={job.generation} job={job} />
          <IconButton label="Details" className="lg:hidden" onClick={() => setDetails(true)}>
            <PanelRight aria-hidden />
          </IconButton>
        </>
      }
      toolbar={
        job.change.state !== "none" && (
          <button
            type="button"
            onClick={() => setDetails(true)}
            className="flex w-full items-center gap-2 border-t px-4 py-2 text-left text-xs text-muted-foreground focus-inset lg:hidden"
          >
            <ChangeChip change={job.change} />
            <span className="min-w-0 flex-1 truncate">
              {job.change.blockers[0] ?? visibleText(job.change.branch ?? "")}
            </span>
            Details
          </button>
        )
      }
    >
      <div data-job-page className="flex h-full min-h-0">
        <div className="flex min-w-0 flex-1 flex-col">
          <Transcript log={log} task={job.task} live={live} requests={requests ?? []} />
          <Composer job={job} />
        </div>
        <aside
          aria-label="Details"
          className="hidden w-76 shrink-0 overflow-y-auto border-l lg:block"
        >
          <Details job={job} />
        </aside>
        <Dialog open={details} onClose={() => setDetails(false)} title="Details">
          <div className="-mx-5 -mt-2">
            <Details job={job} />
          </div>
        </Dialog>
      </div>
    </Page>
  );
}

function Elapsed({ job }: { job: JobDetail }) {
  const now = useNow(job.startedAt !== null && job.endedAt === null);
  if (!job.startedAt) return null;
  const end = job.endedAt ? Date.parse(job.endedAt) : now;
  return (
    <span
      className="text-xs text-muted-foreground tabular-nums max-sm:hidden"
      title={`Started ${fullTime(job.startedAt)}`}
    >
      {duration(end - Date.parse(job.startedAt))}
    </span>
  );
}

function JobMenu({ job }: { job: JobDetail }) {
  const [asking, setAsking] = useState(false);
  const has = (step: string) => job.steps.includes(step);
  const active = has("cancel");
  return (
    <>
      <Menu
        trigger={
          <IconButton label="Job actions">
            <Ellipsis aria-hidden />
          </IconButton>
        }
      >
        {has("openWorkspace") && (
          <MenuItem
            icon={<SquareArrowOutUpRight aria-hidden />}
            onSelect={() => openWorkspace(job.id)}
          >
            Open workspace
          </MenuItem>
        )}
        {has("hold") && (
          <MenuItem icon={<CirclePause aria-hidden />} onSelect={() => takeStep(job.id, "hold")}>
            Hold
          </MenuItem>
        )}
        {has("resume") && (
          <MenuItem icon={<CirclePlay aria-hidden />} onSelect={() => takeStep(job.id, "resume")}>
            Resume
          </MenuItem>
        )}
        {has("interrupt") && (
          <MenuItem
            icon={<CircleStop aria-hidden />}
            onSelect={() => takeStep(job.id, "interrupt")}
          >
            Interrupt
          </MenuItem>
        )}
        {has("finish") && (
          <MenuItem icon={<CirclePlay aria-hidden />} onSelect={() => takeStep(job.id, "finish")}>
            Finish
          </MenuItem>
        )}
        {has("retry") && (
          <MenuItem icon={<RotateCw aria-hidden />} onSelect={() => takeStep(job.id, "retry")}>
            Try again
          </MenuItem>
        )}
        <MenuItem icon={<Link2 aria-hidden />} onSelect={() => copy(location.href, "Link copied")}>
          Copy link
        </MenuItem>
        {active && (
          <>
            <MenuLine />
            <MenuItem danger icon={<CircleSlash aria-hidden />} onSelect={() => setAsking(true)}>
              Cancel job
            </MenuItem>
          </>
        )}
      </Menu>
      <Confirm
        open={asking && active}
        onClose={() => setAsking(false)}
        title={`Cancel ${job.name}?`}
        action="Cancel job"
        run={() => takeStep(job.id, "cancel")}
      >
        The agent stops now. Its last checkpoint stays, so the job can be tried again.
      </Confirm>
    </>
  );
}

const Part = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="border-b px-5 py-4 last:border-b-0">
    <h2 className="mb-2.5 text-xs font-semibold text-muted-foreground">{title}</h2>
    {children}
  </section>
);
const Fact = ({ name, children }: { name: string; children: ReactNode }) => (
  <div className="flex min-h-7 items-center gap-3">
    <dt className="w-22 shrink-0 text-muted-foreground">{name}</dt>
    <dd className="flex min-w-0 flex-1 items-center gap-2">{children}</dd>
  </div>
);

function Details({ job }: { job: JobDetail }) {
  const project = useProjects().byId(job.projectId);
  const { usage } = job;
  return (
    <>
      <Part title="Change">
        <ChangePanel key={`${job.change.headSha}:${job.change.blockers.length}`} job={job} />
      </Part>
      <Part title="Properties">
        {job.reason && <p className="mb-2 rounded-lg bg-muted px-3 py-2">{job.reason}</p>}
        <dl>
          {project && (
            <Fact name="Project">
              <Link
                to="/projects/$projectId"
                params={{ projectId: project.id }}
                className="truncate rounded-sm hover:underline"
              >
                {project.name}
              </Link>
            </Fact>
          )}
          <Fact name="Agent">
            <span className="truncate" title={job.profile?.model ?? undefined}>
              {job.profile?.name ?? "Removed"}
            </span>
          </Fact>
          {job.profile?.model && (
            <Fact name="Model">
              <span className="truncate font-mono text-xs">{job.profile.model}</span>
            </Fact>
          )}
          {job.node && (
            <Fact name="Node">
              <span className="truncate">{job.node.name}</span>
            </Fact>
          )}
          <Fact name="Started by">
            {job.requestedBy ? (
              <>
                <Avatar name={job.requestedBy.name} />
                <span className="truncate">{job.requestedBy.name}</span>
              </>
            ) : job.source.kind === "lictory" ? (
              "Lictory"
            ) : (
              "Service account"
            )}
          </Fact>
          {job.source.kind !== "person" && (
            <Fact name="Source">
              {webLink(job.source.url) ? (
                <a
                  href={webLink(job.source.url)!}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="truncate hover:underline"
                >
                  {job.source.label ?? sourceLabel[job.source.kind]}
                </a>
              ) : (
                (job.source.label ?? sourceLabel[job.source.kind])
              )}
            </Fact>
          )}
          {job.priority !== "normal" && <Fact name="Priority">{priorityLabel[job.priority]}</Fact>}
          {job.interactive && <Fact name="Mode">Interactive</Fact>}
          <Fact name="Created">
            <Time at={job.createdAt} />
          </Fact>
        </dl>
      </Part>
      <Part title="Usage">
        <dl>
          <Fact name="Cost">{cost(usage.costMicroUsd)}</Fact>
          <Fact name="Input">
            <span className="tabular-nums">{count(usage.inputTokens)}</span>
            {usage.cachedInputTokens > 0 && usage.inputTokens > 0 && (
              <span className="text-xs text-muted-foreground tabular-nums">
                {Math.round((usage.cachedInputTokens / usage.inputTokens) * 100)}% cached
              </span>
            )}
          </Fact>
          <Fact name="Output">
            <span className="tabular-nums">{count(usage.outputTokens)}</span>
          </Fact>
        </dl>
      </Part>
      {job.attempts.length > 0 && (
        <Part title="Attempts">
          <ol className="space-y-2.5">
            {job.attempts.toReversed().map((a) => (
              <li key={a.id} className="flex gap-2.5">
                <span className="w-4 shrink-0 text-right text-muted-foreground tabular-nums">
                  {a.generation}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="flex gap-2">
                    <span className="min-w-0 flex-1 truncate">
                      {attemptReasonLabel[a.reason as AttemptReason] ?? a.reason}
                      <span className="text-muted-foreground"> · {a.node}</span>
                    </span>
                    {a.startedAt && a.endedAt && (
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {duration(Date.parse(a.endedAt) - Date.parse(a.startedAt))}
                      </span>
                    )}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {attemptStateLabel[a.state as keyof typeof attemptStateLabel] ?? a.state}
                    {a.error && <span className="break-words"> · {a.error}</span>}
                  </p>
                </div>
              </li>
            ))}
          </ol>
        </Part>
      )}
    </>
  );
}
