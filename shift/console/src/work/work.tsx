import type { Doing } from "@lictory/shift-contracts/band";
import type { Attention, JobView } from "@lictory/shift-contracts/api";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import {
  ArrowRight,
  Boxes,
  CircleX,
  ListPlus,
  Play,
  Plus,
  Search,
  Settings2,
  X,
} from "lucide-react";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { api, read } from "../lib/api.ts";
import { cn } from "../lib/cn.ts";
import { clock, plural, visibleText } from "../lib/format.ts";
import { useShortcuts } from "../lib/keys.ts";
import { causeWords, jobStateLabel } from "../lib/labels.ts";
import { usePhone } from "../lib/media.ts";
import { queries, refreshJob, useProjects, type JobFilter } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import type { WorkSearch } from "../router.tsx";
import { composeJob } from "../shell/new-job-state.ts";
import { Health } from "../projects/health.tsx";
import { Page } from "../shell/page.tsx";
import { on } from "../shell/shortcuts.ts";
import { KeyTile } from "../shell/sidebar.tsx";
import { Chip, Segmented } from "../ui/bits.tsx";
import { Button, buttonClass } from "../ui/button.tsx";
import { More } from "../ui/more.tsx";
import { Select } from "../ui/select.tsx";
import { Empty, Failed, RowsLoading } from "../ui/states.tsx";
import { act } from "../ui/toast.tsx";
import { Away, useAway } from "./away.tsx";
import { BandKey, WorkBand } from "./band.tsx";
import { Decisions } from "./decisions.tsx";
import { FirstRun, OwnRepository, useMaySetUp } from "./first-run.tsx";
import { JobRow, moveRow, rowKeys } from "./job-row.tsx";
import { useNeedsYou } from "./needs.ts";
import { usePlace } from "./place.ts";
import { jump, Section } from "./section.tsx";
import { byCause, placeOf, remedy, type Held } from "./stuck.ts";

const route = getRouteApi("/");
const active = ["assigned", "running"] as const;
const ended = ["completed", "failed", "canceled"] as const;
const pending = ["queued", "held", "waiting"] as const;
type Outcome = "all" | (typeof ended)[number];

export function Work() {
  const { q, project: projectId, mine = false } = route.useSearch();
  const navigate = route.useNavigate();
  const projects = useProjects();
  const project = projectId ? projects.byId(projectId) : undefined;
  useShortcuts({ j: on(() => moveRow(1)), k: on(() => moveRow(-1)) });

  const lists = useRef<HTMLDivElement>(null);
  usePlace(lists, JSON.stringify([q, projectId, mine]));

  const filter: JobFilter = { ...(projectId && { projectId }), ...(mine && { mine }) };
  const canStart = projects.startable.some((p) => !projectId || p.id === projectId);
  const noProjects = projects.ready && !projects.list.length;
  const to = (patch: Partial<WorkSearch>) =>
    void navigate({ search: (now: WorkSearch) => ({ ...now, ...patch }), replace: true });
  return (
    <Page
      title={project?.name ?? "Work"}
      heading={
        project && (
          <span className="flex min-w-0 items-center gap-2.5">
            <KeyTile name={project.key} />
            <span className="truncate">{project.name}</span>
            {project.paused && <Chip>Paused</Chip>}
          </span>
        )
      }
      actions={
        !noProjects && (
          <>
            {q && (
              <Button size="sm" onClick={() => to({ q: undefined })} aria-label="Clear search">
                <span className="max-w-40 truncate">“{q}”</span>
                <X aria-hidden />
              </Button>
            )}
            <Segmented
              label="Whose jobs"
              value={mine ? "mine" : "all"}
              onChange={(value) => to({ mine: value === "mine" || undefined })}
              options={[
                { value: "all", label: "All" },
                { value: "mine", label: "Mine" },
              ]}
            />
            {projectId && (
              <Link
                to="/projects/$projectId"
                params={{ projectId }}
                aria-label="Project settings"
                title="Project settings"
                className={buttonClass("ghost", "icon")}
              >
                <Settings2 aria-hidden />
              </Link>
            )}
            {canStart && (
              <Button variant="primary" className="md:hidden" onClick={composeJob}>
                <Plus aria-hidden />
                <span className={cn(projectId && "sr-only")}>New job</span>
              </Button>
            )}
          </>
        )
      }
      // Beside a wide page the sidebar holds the projects.
      toolbar={
        (!projects.ready || projects.list.length > 1) && (
          <div className="px-2 pb-2 md:hidden">
            <Select
              look="quiet"
              label="Project"
              value={projectId ?? "all"}
              onChange={(value) => to({ project: value === "all" ? undefined : value })}
              options={[
                { value: "all", label: "All projects" },
                ...projects.list.map((p) => ({ value: p.id, label: p.name })),
              ]}
            />
          </div>
        )
      }
    >
      <div ref={lists} onKeyDown={rowKeys}>
        {q ? (
          <Results filter={{ ...filter, search: q }} term={q} />
        ) : (
          <Overview filter={filter} canStart={canStart} noProjects={noProjects} />
        )}
      </div>
    </Page>
  );
}

const List = ({
  jobs,
  doing,
  action,
  quiet = false,
}: {
  jobs: readonly JobView[];
  doing?: readonly Doing[] | undefined;
  action?: ((job: JobView) => ReactNode) | undefined;
  quiet?: boolean;
}) => (
  <ul>
    {jobs.map((job) => (
      <JobRow
        key={job.id}
        job={job}
        doing={doing?.find((d) => d.jobId === job.id)}
        action={action?.(job)}
        quiet={quiet}
      />
    ))}
  </ul>
);
const counted = (n: number, more: boolean) => (more ? `${n}+` : n);

function Overview({
  filter,
  canStart,
  noProjects,
}: {
  filter: JobFilter;
  canStart: boolean;
  noProjects: boolean;
}) {
  const maySetUp = useMaySetUp();
  const wide = !usePhone();
  const running = useInfiniteQuery(queries.jobPages({ ...filter, states: active, limit: 50 }));
  const waiting = useInfiniteQuery(queries.jobPages({ ...filter, states: pending, limit: 50 }));
  const [outcome, setOutcome] = useState<Outcome>("all");
  const [by, setBy] = useState("all");
  const recent = useInfiniteQuery(
    queries.jobPages({
      ...filter,
      states: outcome === "all" ? ended : [outcome],
      ...(by !== "all" && !filter.mine && { requestedBy: by }),
      limit: 30,
    }),
  );
  const { query: needs, items, count, failed: failures } = useNeedsYou(filter);
  const { data: doing } = useQuery({
    ...queries.doing({
      ...(filter.projectId && { projectId: filter.projectId }),
      ...(filter.mine && { mine: "true" }),
    }),
    enabled: (running.data?.pages[0]?.jobs.length ?? 0) > 0,
  });
  const [since, close] = useAway();
  const band = useQuery({
    ...queries.band({
      ...(filter.projectId && { projectId: filter.projectId }),
      ...(filter.mine && { mine: "true" }),
    }),
    enabled: wide,
  });
  const all = [needs, running, waiting, recent];
  const failed = all.find((r) => r.isError && r.data === undefined);
  if (failed)
    return (
      <Failed
        error={failed.error}
        retry={() => all.filter((r) => r.isError).forEach((r) => void r.refetch())}
      />
    );
  if (noProjects && !maySetUp)
    return (
      <Empty
        icon={<Boxes />}
        title="No projects yet"
        action={
          <Link to="/projects" className={buttonClass()}>
            Go to projects
          </Link>
        }
      >
        A project is a repository agents work in.
      </Empty>
    );
  // Everything appears together, so that nothing moves when one of them arrives.
  const here = all.every((r) => r.data) && !(wide && band.isPending);
  const outages = (
    <Outages
      all={
        here
          ? (needs.data?.pages[0]?.outages?.filter(
              (line) =>
                line.kind !== "repository" ||
                !waiting.data?.pages.some((page) =>
                  page.jobs.some((j) => j.projectId === line.id && j.wait?.on === "host"),
                ),
            ) ?? [])
          : []
      }
    />
  );
  const frame = (counts: ReactNode, rest: ReactNode) => (
    <div className="pb-8">
      {since !== null && <Away since={since} close={close} {...filter} />}
      {outages}
      <OwnRepository />
      {filter.projectId && <Health projectId={filter.projectId} />}
      <div className="space-y-2 px-4 pt-3 empty:hidden md:px-5">
        {(counts || (wide && ran)) && (
          <div className="flex min-h-5 flex-wrap items-center justify-between gap-x-6 gap-y-1">
            {counts}
            {wide && ran && <BandKey outages={ran.outages.length > 0} />}
          </div>
        )}
        {wide && ran && <WorkBand data={ran} />}
      </div>
      {rest}
    </div>
  );
  const ran = here && band.data?.bars.length ? band.data : null;
  if (!running.data || !waiting.data || !recent.data || !needs.data || !here)
    return frame(null, <RowsLoading rows={9} label="Loading jobs" />);
  // A job stands in the first group it belongs to. The lists arrive one after another.
  const shown = new Set<string>();
  const unique = (job: JobView) => !shown.has(job.id) && shown.add(job.id);
  const decisions = items.filter((i) => unique(i.job));
  const live = running.data.pages.flatMap((p) => p.jobs).filter(unique);
  const { queued, stuck } = byCause(waiting.data.pages.flatMap((p) => p.jobs).filter(unique));
  const others = (needs.data.pages[0]?.others ?? [])
    .map((g) => ({ ...g, jobs: g.jobs.filter(unique) }))
    .filter((g) => g.jobs.length);
  const past = recent.data.pages.flatMap((p) => p.jobs).filter(unique);
  const stuckJobs = stuck.reduce((sum, g) => sum + g.jobs.length, 0);
  const pendingJobs = queued.length + stuckJobs;
  const filtered = outcome !== "all" || by !== "all";
  const begun = filtered || count + failures + others.length + live.length + past.length > 0;
  const held = stuckJobs > 0 && (
    <Section id="stuck" title="Stuck" count={counted(stuckJobs, waiting.hasNextPage)}>
      {stuck.map((group) => (
        <Stuck key={group.jobs[0]!.id} group={group} />
      ))}
    </Section>
  );
  const more = running.hasNextPage || waiting.hasNextPage;
  const working = (live.length + queued.length > 0 || more) && (
    <Section
      id="progress"
      title="In progress"
      count={counted(live.length + queued.length, running.hasNextPage)}
    >
      <List jobs={[...live, ...queued]} doing={doing} />
      <More query={running} />
      <More query={waiting} />
    </Section>
  );
  // The first steps stay until a job ran. What is broken belongs to them.
  if (!begun && maySetUp && !filter.mine && !filter.projectId)
    return (
      <div className="pb-8">
        <Outages all={needs.data?.pages[0]?.outages?.filter((line) => line.kind === "hub") ?? []} />
        <FirstRun started={pendingJobs > 0} />
        {held}
        {queued.length > 0 && working}
      </div>
    );
  if (!begun && !pendingJobs)
    return (
      <>
        {outages}
        {filter.projectId && <Health projectId={filter.projectId} />}
        <Empty
          icon={<ListPlus />}
          title={filter.mine ? "You have no jobs" : "No jobs yet"}
          action={canStart && <Button onClick={composeJob}>New job</Button>}
        />
      </>
    );
  const parts = [
    [count === 1 ? "needs you" : "need you", count, false, "needs"],
    ["failed", failures, false, "failed"],
    ["stuck", stuckJobs, waiting.hasNextPage, "stuck"],
    ["running", live.filter((j) => !j.wait).length, running.hasNextPage, "progress"],
    ["waiting", live.filter((j) => j.wait).length, false, "progress"],
    ["queued", queued.length, false, "progress"],
  ] as const;
  return frame(
    // One line of numbers: what was done meanwhile, or what is on now.
    since === null && (
      <p className="text-muted-foreground">
        {parts
          .filter(([, n]) => n > 0)
          .map(([name, n, more, id], i) => (
            <Fragment key={name}>
              {i > 0 && " · "}
              <button
                type="button"
                onClick={() => jump(id)}
                className="rounded-sm underline-offset-3 hover:text-foreground hover:underline touch:py-2"
              >
                {counted(n, more)} {name}
              </button>
            </Fragment>
          ))}
      </p>
    ),
    <>
      <Arrivals key={`${filter.projectId} ${filter.mine}`} items={items} />
      <Decisions
        id="needs"
        title="Needs you"
        mark={count > 0 && <span className="lamp" aria-hidden />}
        count={count}
        items={decisions.filter((i) => i.kind !== "failed")}
        empty="Nothing waits for you."
      />
      <Decisions
        id="failed"
        title="Failed"
        mark={<CircleX className="size-4 text-destructive" aria-hidden />}
        count={failures}
        items={decisions.filter((i) => i.kind === "failed")}
      />
      <More query={needs} />
      {others.length > 0 && (
        <Section
          id="others"
          title="Failed for others in the last day"
          count={others.reduce((sum, g) => sum + g.count, 0)}
        >
          {others.map((g) => (
            <Others
              key={g.cause + g.projectId}
              {...g}
              all={() => {
                setOutcome("failed");
                setBy("all");
                jump("history");
              }}
            />
          ))}
        </Section>
      )}
      {held}
      {working}
      {(filtered || past.length > 0 || recent.hasNextPage) && (
        <Section
          id="history"
          title="History"
          action={<HistoryFilter {...{ outcome, setOutcome, by, setBy }} mine={!!filter.mine} />}
        >
          <List jobs={past} />
          {!past.length && !recent.hasNextPage && (
            <p className="px-4 py-3 text-muted-foreground md:px-5">None.</p>
          )}
          <More query={recent} />
        </Section>
      )}
    </>,
  );
}

/** Says aloud what began to need a person while the page was open. */
function Arrivals({ items }: { items: ReturnType<typeof useNeedsYou>["items"] }) {
  const known = useRef(new Set(items.map((i) => `${i.kind} ${i.job.id}`)));
  const [said, setSaid] = useState("");
  useEffect(() => {
    const fresh = items.filter((i) => !known.current.has(`${i.kind} ${i.job.id}`));
    known.current = new Set(items.map((i) => `${i.kind} ${i.job.id}`));
    if (fresh.length)
      setSaid(
        fresh.length === 1
          ? `Needs you: ${fresh[0]!.job.name} ${fresh[0]!.job.title}`
          : `${fresh.length} more need you`,
      );
  }, [items]);
  return (
    <p role="status" className="sr-only">
      {said}
    </p>
  );
}

/** What is down, and where that is ended. */
const Outages = ({ all }: { all: NonNullable<Attention["outages"]> }) => (
  <div role="status">
    {all.map(({ id, name, kind, text, until }) => (
      <p key={kind + id} className="px-4 pt-2 wrap-anywhere md:px-5">
        {kind === "hub" ? (
          <strong className="text-destructive">{name}</strong>
        ) : (
          <Link
            to={placeOf({ kind, id })}
            className="rounded-sm font-semibold text-destructive underline underline-offset-3"
          >
            {name}
          </Link>
        )}
        {text.startsWith(name) && /^(?:[ :,.]|$)/.test(text.slice(name.length))
          ? text.slice(name.length)
          : " · " + text}
        {until &&
          (Date.parse(until) > Date.now()
            ? ` Tries again at ${clock(until)}.`
            : " Waiting to retry.")}
      </p>
    ))}
  </div>
);

/** Which jobs of the past. Whose: for who may see the list of people. */
function HistoryFilter({
  outcome,
  setOutcome,
  by,
  setBy,
  mine,
}: {
  outcome: Outcome;
  setOutcome: (outcome: Outcome) => void;
  by: string;
  setBy: (by: string) => void;
  mine: boolean;
}) {
  const { can } = useMe();
  const people = useQuery({ ...queries.members(), enabled: can("manageMembers") && !mine });
  return (
    <>
      <Select
        look="quiet"
        label="Outcome"
        value={outcome}
        onChange={setOutcome}
        options={[
          { value: "all", label: "All outcomes" },
          ...ended.map((value) => ({ value, label: jobStateLabel[value] })),
        ]}
      />
      {!mine && (people.data?.length ?? 0) > 1 && (
        <Select
          look="quiet"
          label="Person"
          value={by}
          onChange={setBy}
          options={[
            { value: "all", label: "Everyone" },
            ...people.data!.map((m) => ({ value: m.id, label: m.name })),
          ]}
        />
      )}
    </>
  );
}

/** What failed for other people from one cause: who keeps the platform looks there. */
function Others({
  cause,
  projectId,
  count,
  error,
  jobs,
  all,
}: NonNullable<Attention["others"]>[number] & { all: () => void }) {
  const { can } = useMe();
  const { byId } = useProjects();
  const fix = remedy[cause as keyof typeof remedy];
  return (
    <div className="border-b last:border-b-0">
      <div className="flex items-center gap-3 px-4 pt-2.5 pb-1 md:px-5">
        <p className="min-w-0 flex-1 wrap-anywhere">
          {byId(projectId)?.name}: {causeWords(cause)}
          {error && (
            <span className="line-clamp-1 text-xs text-muted-foreground">
              {visibleText(error.split("\n")[0]!)}
            </span>
          )}
        </p>
        {fix && can(fix.needs) && (
          <Link to={fix.to} className={buttonClass("ghost", "sm", "-mr-2")}>
            {fix.label}
            <ArrowRight aria-hidden />
          </Link>
        )}
      </div>
      <List jobs={jobs} quiet />
      {count > jobs.length && (
        <Button variant="ghost" size="sm" className="mx-2 mb-1.5" onClick={all}>
          {plural(count - jobs.length, "more job")}
        </Button>
      )}
    </div>
  );
}

const FEW = 3;
/** What holds these jobs, once, and where to end it. */
function Stuck({ group: { on: cause, wait, jobs } }: { group: Held }) {
  const [open, setOpen] = useState(false);
  const { can } = useMe();
  const { byId, may } = useProjects();
  const fix = remedy[cause];
  const projectId = jobs[0]!.projectId;
  const repository = cause === "host" && !wait.connectionId;
  const shown = open ? jobs : jobs.slice(0, FEW);
  const resume = (job: JobView) =>
    cause === "held" &&
    may(job.projectId, "steerJob") && (
      <Button
        size="sm"
        aria-label={`Resume ${job.name}`}
        onClick={() =>
          act(async () => {
            await read(
              api.jobs[":id"].steps.$post({ param: { id: job.id }, json: { step: "resume" } }),
            );
            await refreshJob(job.id);
          }, `${job.name} resumed`)
        }
      >
        <Play aria-hidden />
        Resume
      </Button>
    );
  const link =
    cause === "paused" || repository
      ? { to: `/projects/${projectId}`, label: "Project" }
      : fix && can(fix.needs)
        ? fix
        : null;
  const said = { held: "On hold", person: "Somebody else is asked" }[cause as string];
  return (
    <div className="border-b last:border-b-0">
      <div className="flex items-center gap-3 px-4 pt-2.5 pb-1 md:px-5">
        <p className="min-w-0 flex-1 wrap-anywhere">
          {(cause === "paused" || repository) && `${byId(projectId)?.name}: `}
          {said ?? wait.text}
          {/* What a budget says names its time already. */}
          {wait.until && cause !== "budget" && (
            <span className="text-muted-foreground"> Tries again at {clock(wait.until)}.</span>
          )}
        </p>
        {repository &&
        wait.until &&
        Date.parse(wait.until) > Date.now() &&
        may(projectId, "manageProject") ? (
          <Button
            size="sm"
            onClick={() =>
              act(async () => {
                await read(
                  api.projects[":id"].steps.$post({
                    param: { id: projectId },
                    json: { step: "retry" },
                  }),
                );
                await refreshJob(jobs[0]!.id);
              })
            }
          >
            Try now
          </Button>
        ) : (
          link && (
            <Link to={link.to} className={buttonClass("ghost", "sm", "-mr-2")}>
              {link.label}
              <ArrowRight aria-hidden />
            </Link>
          )
        )}
      </div>
      <List jobs={shown} quiet={!said} action={cause === "held" ? resume : undefined} />
      {jobs.length > shown.length && (
        <Button variant="ghost" size="sm" className="mx-2 mb-1.5" onClick={() => setOpen(true)}>
          {plural(jobs.length - shown.length, "more job")}
        </Button>
      )}
    </div>
  );
}

function Results({ filter, term }: { filter: JobFilter; term: string }) {
  const found = useInfiniteQuery(queries.jobPages({ ...filter, limit: 50 }));
  if (found.isError && !found.data) return <Failed error={found.error} retry={found.refetch} />;
  if (!found.data) return <RowsLoading label="Searching" />;
  const jobs = found.data.pages.flatMap((p) => p.jobs);
  return (
    <>
      <p role="status" className="sr-only">
        {found.isFetching
          ? ""
          : jobs.length
            ? `${jobs.length}${found.hasNextPage ? " or more" : ""} found`
            : "Nothing found"}
      </p>
      {jobs.length ? (
        <>
          <List jobs={jobs} />
          <More query={found} />
        </>
      ) : (
        <Empty icon={<Search />} title={`Nothing matches “${term}”`}>
          Try a job name, task, branch, pull request number or file path.
        </Empty>
      )}
    </>
  );
}
