import type { JobView, RequestView } from "@lictory/shift-contracts/api";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { ArrowRight, Boxes, Hand, ListPlus, Plus, Search, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { visibleText } from "../lib/format.ts";
import { useShortcuts } from "../lib/keys.ts";
import { queries, useProjects, type JobFilter } from "../lib/queries.ts";
import type { WorkSearch } from "../router.tsx";
import { newJob } from "../shell/new-job-state.ts";
import { Page } from "../shell/page.tsx";
import { letters } from "../shell/shortcuts.ts";
import { Kbd, Segmented, Time } from "../ui/bits.tsx";
import { Button, buttonClass, IconButton } from "../ui/button.tsx";
import { Select } from "../ui/select.tsx";
import { Empty, Failed, RowsLoading } from "../ui/states.tsx";
import { FirstRun, useMaySetUp } from "./first-run.tsx";
import { JobRow, moveRow, rowKeys } from "./job-row.tsx";
import { active, ended, LIMIT, useNeedsYou } from "./needs.ts";
import { RequestAnswer } from "./request-card.tsx";

const route = getRouteApi("/");
const queued = ["queued", "held"] as const;

export function Work() {
  const { q = "", project, mine = false } = route.useSearch();
  const navigate = route.useNavigate();
  const projects = useProjects();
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
  const letter = (run: () => void) => () => letters.get() && run();
  useShortcuts({
    "/": letter(() => search.current?.focus()),
    j: letter(() => moveRow(1)),
    k: letter(() => moveRow(-1)),
  });

  const filter: JobFilter = { ...(project && { projectId: project }), ...(mine && { mine }) };
  const canStart = projects.startable.some((p) => !project || p.id === project);
  const noProjects = projects.ready && !projects.list.length;
  const start = () => newJob.set(project ? { projectId: project } : {});
  return (
    <Page
      title="Work"
      actions={
        canStart && (
          <Button variant="primary" onClick={start} aria-keyshortcuts="n">
            <Plus aria-hidden />
            New job
          </Button>
        )
      }
      toolbar={
        !noProjects && (
          <div className="flex flex-wrap items-center gap-1.5 px-4 pb-2.5 md:px-5">
            <div className="relative min-w-40 flex-1 md:max-w-72">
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
                className="field h-7 rounded-full pr-8 pl-8 touch:h-9"
              />
              {term ? (
                <IconButton
                  label="Clear search"
                  className="absolute top-0 right-0 touch:size-9"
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
        )
      }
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

export function Section({
  title,
  count,
  children,
}: {
  title: string;
  count?: number | string;
  children: ReactNode;
}) {
  return (
    <section aria-label={title}>
      <h2 className="sticky top-0 z-10 flex h-8 items-center gap-2 border-b bg-tray px-4 text-xs font-semibold md:px-5">
        {title}
        {count !== undefined && (
          <span className="font-normal text-muted-foreground tabular-nums">{count}</span>
        )}
      </h2>
      {children}
    </section>
  );
}
const List = ({ jobs }: { jobs: readonly JobView[] }) => (
  <ul className="border-b">
    {jobs.map((job) => (
      <JobRow key={job.id} job={job} />
    ))}
  </ul>
);
const counted = (page: { jobs: readonly JobView[]; next: string | null }) =>
  page.next ? `${page.jobs.length}+` : page.jobs.length;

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
  const running = useQuery(queries.jobs({ ...filter, states: active, limit: LIMIT }));
  const waiting = useQuery(queries.jobs({ ...filter, states: queued, limit: LIMIT }));
  const { queries: needs, asked, changes, count } = useNeedsYou(filter);
  const recent = useInfiniteQuery(queries.jobPages({ ...filter, states: ended, limit: 30 }));
  const all = [...needs, running, waiting, recent];
  const failed = all.find((r) => r.isError && r.data === undefined);
  if (failed)
    return (
      <Failed
        error={failed.error}
        retry={() => all.filter((r) => r.isError).forEach((r) => void r.refetch())}
      />
    );
  if (!running.data || !waiting.data || !recent.data || needs.some((r) => !r.data))
    return <RowsLoading rows={9} label="Loading jobs" />;

  const shown = new Set(changes.map((j) => j.id));
  const past = recent.data.pages.flatMap((p) => p.jobs).filter((j) => !shown.has(j.id));
  const nothing =
    !asked.length &&
    !changes.length &&
    !running.data.jobs.length &&
    !waiting.data.jobs.length &&
    !past.length;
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
    <>
      {count > 0 && (
        <Section title="Needs you" count={count}>
          <ul>
            {asked.map((request) => (
              <RequestRow key={request.id} request={request} />
            ))}
            {changes.map((job) => (
              <JobRow
                key={job.id}
                job={job}
                note={job.change.problem ?? job.change.blockers.join(" ")}
              />
            ))}
          </ul>
        </Section>
      )}
      <Section title="Running" count={counted(running.data)}>
        {running.data.jobs.length ? (
          <List jobs={running.data.jobs} />
        ) : (
          <p className="border-b px-4 py-3 text-muted-foreground md:px-5">Nothing is running.</p>
        )}
      </Section>
      {waiting.data.jobs.length > 0 && (
        <Section title="Queued" count={counted(waiting.data)}>
          <List jobs={waiting.data.jobs} />
        </Section>
      )}
      {past.length > 0 && (
        <Section title="Recent">
          <List jobs={past} />
          <More query={recent} />
        </Section>
      )}
    </>
  );
}
export function More({
  query,
}: {
  query: {
    hasNextPage: boolean;
    isFetchingNextPage: boolean;
    fetchNextPage: () => Promise<unknown>;
  };
}) {
  if (!query.hasNextPage) return null;
  return (
    <div className="flex justify-center py-4">
      <Button size="sm" busy={query.isFetchingNextPage} onClick={() => query.fetchNextPage()}>
        Show more
      </Button>
    </div>
  );
}

function RequestRow({ request }: { request: RequestView }) {
  return (
    <li className="grid grid-cols-[1rem_minmax(0,1fr)] gap-x-3 border-b px-4 py-3 md:px-5">
      <Hand className="mt-0.5 size-4 text-warning" aria-hidden />
      <div className="min-w-0 max-w-3xl">
        <div className="flex items-start gap-3">
          <h3 className="min-w-0 flex-1 font-medium break-words">{visibleText(request.title)}</h3>
          <Time at={request.createdAt} className="text-xs" />
        </div>
        <Link
          data-row
          to="/jobs/$jobId"
          params={{ jobId: request.jobId }}
          className="mt-0.5 mb-2.5 inline-flex max-w-full items-center gap-1.5 rounded-sm text-xs text-muted-foreground hover:text-foreground"
        >
          <span className="font-mono">{request.jobName}</span>
          <span className="truncate">{visibleText(request.jobTitle)}</span>
          <ArrowRight className="size-3 shrink-0" aria-hidden />
        </Link>
        <RequestAnswer request={request} />
      </div>
    </li>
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
          Search finds titles and names like PAY-12.
        </Empty>
      )}
    </>
  );
}
