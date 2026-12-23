import type { Doing } from "@lictory/shift-contracts/band";
import type { JobView } from "@lictory/shift-contracts/api";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { ArrowRight, Boxes, ListPlus, Play, Plus, Search, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, read } from "../lib/api.ts";
import { clock, plural } from "../lib/format.ts";
import { useShortcuts } from "../lib/keys.ts";
import { useWide } from "../lib/media.ts";
import { queries, refreshJob, useProjects, type JobFilter } from "../lib/queries.ts";
import { useMe } from "../lib/session.ts";
import type { WorkSearch } from "../router.tsx";
import { newJob } from "../shell/new-job-state.ts";
import { Page } from "../shell/page.tsx";
import { on } from "../shell/shortcuts.ts";
import { Kbd, Segmented } from "../ui/bits.tsx";
import { Button, buttonClass, IconButton } from "../ui/button.tsx";
import { More } from "../ui/more.tsx";
import { Select } from "../ui/select.tsx";
import { Empty, Failed, RowsLoading } from "../ui/states.tsx";
import { act } from "../ui/toast.tsx";
import { Away } from "./away.tsx";
import { WorkBand } from "./band.tsx";
import { Decisions } from "./decisions.tsx";
import { FirstRun, useMaySetUp } from "./first-run.tsx";
import { JobRow, moveRow, rowKeys } from "./job-row.tsx";
import { useNeedsYou } from "./needs.ts";
import { byCause, remedy, type Held } from "./stuck.ts";

const route = getRouteApi("/");
const active = ["assigned", "running"] as const;
const ended = ["completed", "failed", "canceled"] as const;
const pending = ["queued", "held", "waiting"] as const;

export function Work() {
  const { q = "", project, mine = false } = route.useSearch();
  const navigate = route.useNavigate();
  const projects = useProjects();
  const wide = useWide();
  const search = useRef<HTMLInputElement>(null);
  const [term, setTerm] = useState(q);
  useEffect(() => setTerm(q), [q]);
  useEffect(() => {
    if (term.trim() === q) return;
    const timer = setTimeout(
      () =>
        void navigate({
          search: (now: WorkSearch) => ({ ...now, q: term.trim() || undefined }),
          replace: true,
        }),
      200,
    );
    return () => clearTimeout(timer);
  }, [term, q, navigate]);
  useShortcuts({
    "/": on(() => search.current?.focus()),
    j: on(() => moveRow(1)),
    k: on(() => moveRow(-1)),
  });

  const filter: JobFilter = { ...(project && { projectId: project }), ...(mine && { mine }) };
  const canStart = projects.startable.some((p) => !project || p.id === project);
  const noProjects = projects.ready && !projects.list.length;
  const start = () => newJob.set(project ? { projectId: project } : {});
  const filters = !noProjects && (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 lg:justify-end">
      <div className="relative min-w-36 flex-1 lg:max-w-64">
        <Search
          className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground"
          aria-hidden
        />
        <input
          ref={search}
          type="search"
          value={term}
          onChange={(e) => setTerm(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setTerm("");
              e.currentTarget.blur();
            }
            if (e.key === "ArrowDown") {
              e.preventDefault();
              moveRow(1);
            }
          }}
          placeholder="Search jobs"
          aria-label="Search jobs"
          className="field h-8 pr-8 pl-8 touch:h-10"
        />
        {term ? (
          <IconButton
            label="Clear search"
            className="absolute top-0.5 right-0.5 touch:top-0 touch:right-0"
            onClick={() => {
              setTerm("");
              search.current?.focus();
            }}
          >
            <X aria-hidden />
          </IconButton>
        ) : (
          <span className="absolute top-1/2 right-2 -translate-y-1/2 touch:hidden">
            <Kbd keys="/" />
          </span>
        )}
      </div>
      <Segmented
        label="Whose jobs"
        value={mine ? "mine" : "all"}
        onChange={(value) =>
          void navigate({
            search: (now: WorkSearch) => ({ ...now, mine: value === "mine" || undefined }),
            replace: true,
          })
        }
        options={[
          { value: "all", label: "All" },
          { value: "mine", label: "Mine" },
        ]}
      />
      {projects.list.length > 1 && (
        <Select
          look="quiet"
          label="Project"
          value={project ?? "all"}
          onChange={(value) =>
            void navigate({
              search: (now: WorkSearch) => ({
                ...now,
                project: value === "all" ? undefined : value,
              }),
              replace: true,
            })
          }
          options={[
            { value: "all", label: "All projects" },
            ...projects.list.map((p) => ({ value: p.id, label: p.name })),
          ]}
        />
      )}
    </div>
  );
  return (
    <Page
      title="Work"
      actions={
        <>
          {wide && filters}
          {canStart && (
            <Button variant="primary" onClick={start} aria-keyshortcuts="n">
              <Plus aria-hidden />
              New job
            </Button>
          )}
        </>
      }
      toolbar={!wide && filters && <div className="flex px-4 pb-2.5 md:px-5">{filters}</div>}
    >
      <div onKeyDown={rowKeys}>
        {q ? (
          <Results filter={{ ...filter, search: q }} term={q} />
        ) : (
          <Overview filter={filter} canStart={canStart} start={start} noProjects={noProjects} />
        )}
      </div>
    </Page>
  );
}

function Section({
  title,
  count,
  children,
}: {
  title: string;
  count?: number | string;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="pt-3">
      <h2 className="sticky top-0 z-10 flex h-9 items-center gap-2 border-b bg-background px-4 font-semibold md:px-5">
        {title}
        {count !== undefined && (
          <span className="font-normal text-muted-foreground tabular-nums">{count}</span>
        )}
      </h2>
      {children}
    </section>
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
  action?: (job: JobView) => ReactNode;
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
  start,
  noProjects,
}: {
  filter: JobFilter;
  canStart: boolean;
  start: () => void;
  noProjects: boolean;
}) {
  const maySetUp = useMaySetUp();
  const running = useInfiniteQuery(queries.jobPages({ ...filter, states: active, limit: 50 }));
  const waiting = useInfiniteQuery(queries.jobPages({ ...filter, states: pending, limit: 50 }));
  const recent = useInfiniteQuery(queries.jobPages({ ...filter, states: ended, limit: 30 }));
  const { query: needs, items, count } = useNeedsYou(filter);
  const { data: doing } = useQuery({
    ...queries.doing({
      ...(filter.projectId && { projectId: filter.projectId }),
      ...(filter.mine && { mine: "true" }),
    }),
    enabled: (running.data?.pages[0]?.jobs.length ?? 0) > 0,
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
  if (!running.data || !waiting.data || !recent.data || !needs.data)
    return <RowsLoading rows={9} label="Loading jobs" />;
  // A job stands in the first section it belongs to. The lists arrive one after another.
  const shown = new Set<string>();
  const unique = (job: JobView) => !shown.has(job.id) && shown.add(job.id);
  const decisions = items.filter((i) => unique(i.job));
  const live = running.data.pages.flatMap((p) => p.jobs).filter(unique);
  const { queued, stuck } = byCause(waiting.data.pages.flatMap((p) => p.jobs).filter(unique));
  // Results of one task are compared in one place.
  const compared = new Set(decisions.flatMap((i) => i.job.group?.id ?? []));
  const past = recent.data.pages
    .flatMap((p) => p.jobs)
    .filter((j) => unique(j) && !(j.group && compared.has(j.group.id)));
  const stuckJobs = stuck.reduce((sum, g) => sum + g.jobs.length, 0);
  const nothing = !count && !live.length && !queued.length && !stuckJobs && !past.length;
  if (nothing && maySetUp && !filter.mine && !filter.projectId) return <FirstRun />;
  if (nothing)
    return noProjects ? (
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
    ) : (
      <Empty
        icon={<ListPlus />}
        title={filter.mine ? "You have no jobs" : "No jobs yet"}
        action={canStart && <Button onClick={start}>New job</Button>}
      />
    );
  return (
    <div className="pb-8">
      <Arrivals key={`${filter.projectId} ${filter.mine}`} items={items} />
      <Away {...filter} />
      <WorkBand {...filter} />
      {/* Stays when it is empty, so that undoing a dismissal has a place. */}
      <Section title="Needs you" count={count}>
        {!count && (
          <p className="px-4 py-3 text-muted-foreground md:px-5">Nothing waits for you.</p>
        )}
        <Decisions items={decisions} />
        <More query={needs} />
      </Section>
      {stuckJobs > 0 && (
        <Section title="Stuck" count={counted(stuckJobs, waiting.hasNextPage)}>
          {stuck.map((group) => (
            <Stuck key={group.jobs[0]!.id} group={group} />
          ))}
        </Section>
      )}
      <Section title="Running" count={counted(live.length, running.hasNextPage)}>
        {live.length ? (
          <List jobs={live} doing={doing} />
        ) : (
          <p className="px-4 py-3 text-muted-foreground md:px-5">Nothing is running.</p>
        )}
        <More query={running} />
      </Section>
      {(queued.length > 0 || waiting.hasNextPage) && (
        <Section title="Queued" count={counted(queued.length, waiting.hasNextPage)}>
          <List jobs={queued} />
          <More query={waiting} />
        </Section>
      )}
      {(past.length > 0 || recent.hasNextPage) && (
        <Section title="Recent">
          <List jobs={past} />
          <More query={recent} />
        </Section>
      )}
    </div>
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

const FEW = 3;
/** What holds these jobs, once, and where to end it. */
function Stuck({ group: { on: cause, wait, jobs } }: { group: Held }) {
  const [open, setOpen] = useState(false);
  const { can } = useMe();
  const { byId, may } = useProjects();
  const fix = remedy[cause];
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
    cause === "paused"
      ? { to: `/projects/${jobs[0]!.projectId}`, label: "Project" }
      : fix && can(fix.needs)
        ? fix
        : null;
  if (cause === "held" || cause === "person") return <List jobs={jobs} action={resume} />;
  return (
    <div className="border-b last:border-b-0">
      <div className="flex items-center gap-3 px-4 pt-2.5 pb-1 md:px-5">
        <p className="min-w-0 flex-1 wrap-anywhere">
          {cause === "paused" && `${byId(jobs[0]!.projectId)?.name}: `}
          {wait.text}
          {/* What a budget says names its time already. */}
          {wait.until && cause !== "budget" && (
            <span className="text-muted-foreground"> Tries again at {clock(wait.until)}.</span>
          )}
        </p>
        {link && (
          <Link to={link.to} className={buttonClass("ghost", "sm", "-mr-2")}>
            {link.label}
            <ArrowRight aria-hidden />
          </Link>
        )}
      </div>
      <List jobs={shown} quiet />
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
