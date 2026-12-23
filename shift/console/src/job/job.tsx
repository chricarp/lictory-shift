import { jobMachine } from "@lictory/shift-contracts";
import type { JobDetail, RequestView } from "@lictory/shift-contracts/api";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import {
  CirclePause,
  CirclePlay,
  CircleSlash,
  CircleStop,
  Ellipsis,
  Infinity as Forever,
  Info,
  Link2,
  LockOpen,
  MessageCircleReply,
  RotateCw,
  SlidersHorizontal,
  SquareArrowOutUpRight,
  Upload,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { api, Failure, read } from "../lib/api.ts";
import { cn } from "../lib/cn.ts";
import { cost, duration, fullTime, visibleText, webLink } from "../lib/format.ts";
import { createJobLog } from "../lib/job-log.ts";
import { queries, useProjects, watchJob } from "../lib/queries.ts";
import { recall, remember } from "../lib/recall.ts";
import { useMe } from "../lib/session.ts";
import { useStore } from "../lib/store.ts";
import { createReader } from "../lib/transcript.ts";
import { Compare, KeepConfirm } from "../review/compare.tsx";
import { ApproveButton, MergeButton } from "../review/decide.tsx";
import { draftOf } from "../review/draft.ts";
import { objections } from "../review/proof.tsx";
import { Review } from "../review/review.tsx";
import { standingOf, statusOf, type Action } from "../review/standing.ts";
import { TakeAlong } from "../review/take-along.tsx";
import type { JobTab } from "../router.tsx";
import { BackLink, Page, PageLoading, useTitle } from "../shell/page.tsx";
import { useNow } from "../ui/bits.tsx";
import { Button, buttonClass, IconButton } from "../ui/button.tsx";
import { Confirm, Dialog } from "../ui/dialog.tsx";
import { Menu, MenuItem, MenuLine } from "../ui/menu.tsx";
import { Failed } from "../ui/states.tsx";
import { copy } from "../ui/toast.tsx";
import { StatusChip } from "./change-chip.tsx";
import { Composer, modeOf } from "./composer.tsx";
import { Details } from "./details.tsx";
import { doingNow } from "./now.ts";
import { Pinned } from "./pinned.tsx";
import { Progress } from "./progress.tsx";
import { Retry } from "./retry.tsx";
import { keepOpen, sayAgain, takeStep } from "./steps.ts";
import { Transcript } from "./transcript.tsx";
import { openWorkspace } from "./workspace.ts";

const route = getRouteApi("/jobs/$jobId");
const none: readonly RequestView[] = [];

export function JobPage() {
  const { jobId } = route.useParams();
  const { data: job, error, refetch } = useQuery(queries.job(jobId));
  const { me } = useMe();
  const { ready } = useProjects();
  if (!job || (error instanceof Failure && ["not_found", "forbidden"].includes(error.kind)))
    return error ? (
      <Page title="Job" back={<BackLink to="/" label="Back to work" />}>
        <Failed error={error} retry={refetch} />
      </Page>
    ) : (
      <PageLoading />
    );
  return me && ready ? <Job key={job.id} job={job} person={me.person.id} /> : <PageLoading />;
}

/** Where a person starts: at the decision when the work is done, at the work while it goes on. */
const firstTab = (job: JobDetail): JobTab =>
  job.group && !job.group.choice && job.endedAt
    ? "compare"
    : job.endedAt && job.state !== "canceled" && (job.change.state !== "none" || job.summary)
      ? "review"
      : "activity";

function Job({ job, person }: { job: JobDetail; person: string }) {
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
  const { events } = useStore(log.state);
  const [reader] = useState(() => createReader(job.task));
  const entries = useMemo(() => reader(events), [reader, events]);
  const { data: requests = none } = useQuery(queries.requests(id));

  const navigate = route.useNavigate();
  const { view } = route.useSearch();
  // Chosen once: a page must not change under a reader because the job ended.
  const [start] = useState(() => firstTab(job));
  const tab = view === "compare" && !job.group ? start : (view ?? start);
  const show = (next: JobTab) => void navigate({ search: { view: next }, replace: true });

  const seenKey = `job.read.${person}`;
  const [seen] = useState(() => recall<number>(seenKey, id));
  const newest = events.at(-1)?.seq;
  useEffect(() => {
    if (tab === "activity" && newest !== undefined && !document.hidden)
      remember(seenKey, id, newest);
  }, [tab, newest, seenKey, id]);

  const { byId, may } = useProjects();
  const project = byId(job.projectId);
  const hosted = Boolean(project?.repository.connectionId);
  const standing = standingOf(job, { hosted, mayMerge: may(job.projectId, "mergeChange") });
  const draft = draftOf(person, id);
  const mode = modeOf(job);
  const resend = useMemo(() => mode && ((text: string) => sayAgain(id, mode, text)), [id, mode]);
  const field = useRef<HTMLTextAreaElement>(null);
  const [sent, setSent] = useState(0);
  const live = job.endedAt === null && job.startedAt !== null;

  const run: Record<
    Exclude<Action, "merge" | "approve" | "keep" | "source" | "take">,
    () => unknown
  > = {
    answer: () => document.getElementById("request")?.focus(),
    resume: () => takeStep(id, "resume"),
    retry: () => takeStep(id, "retry"),
    publish: () => takeStep(id, "publish"),
    finish: () => takeStep(id, "finish"),
    review: () => show("review"),
    sendBack: () => {
      const quotes = objections(job);
      draft.set((d) => ({
        ...d,
        quotes: [...d.quotes, ...quotes.filter((q) => !d.quotes.some((o) => o.id === q.id))],
      }));
      field.current?.focus();
    },
  };
  const actions = [standing.action, standing.second].filter(
    (a) => a && !(a === "review" && tab === "review"),
  ) as Action[];
  const button = (action: Action, i: number) => {
    const variant = i === 0 ? "primary" : "secondary";
    switch (action) {
      case "merge":
        return <MergeButton key={action} job={job} />;
      case "approve":
        return <ApproveButton key={action} job={job} main={i === 0} />;
      case "keep":
        return tab === "compare" ? null : <KeepButton key={action} job={job} />;
      case "take":
        return <TakeAlong key={action} job={job} files main={i === 0} />;
      case "source":
        return (
          <a
            key={action}
            href={webLink(job.source.url) ?? undefined}
            target="_blank"
            rel="noopener noreferrer"
            className={buttonClass(variant)}
          >
            Open in Lictory
          </a>
        );
      default: {
        const [label, icon] = words[action];
        return (
          <Button key={action} variant={variant} onClick={run[action]}>
            {icon}
            {label}
          </Button>
        );
      }
    }
  };
  const doing = live && !job.openRequests && !job.wait ? doingNow(entries) : null;
  const tabs: readonly (readonly [JobTab, string])[] = [
    ...(job.group ? [["compare", "Compare"] as const] : []),
    ["review", "Review"],
    ["activity", "Activity"],
  ];
  return (
    <div data-job-page className="flex h-full min-h-0 flex-col">
      <Header job={job} />
      {(standing.text || doing) && (
        <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b bg-tray px-4 py-2 md:px-5">
          <p className="min-w-0 flex-[1_1_16rem] wrap-anywhere">
            {doing ? <DoingNow doing={doing} /> : visibleText(standing.text)}
          </p>
          {actions.length > 0 && <div className="flex gap-2">{actions.map(button)}</div>}
        </div>
      )}
      <Tabs tabs={tabs} value={tab} onChange={show} />
      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="relative min-h-0 flex-1">
            <Kept shown={tab === "review"} name="review">
              <Review
                job={job}
                log={log}
                person={person}
                hosted={hosted}
                draft={mode ? draft : null}
                shown={actions}
                active={tab === "review"}
              />
            </Kept>
            {tab === "activity" && (
              <Panel name="activity">
                {job.detailsRemovedAt && (
                  <p className="border-b px-4 py-3 text-muted-foreground md:px-5">
                    Its task, transcript and diffs were deleted on {fullTime(job.detailsRemovedAt)},
                    as your organization has set.
                  </p>
                )}
                <Transcript
                  log={log}
                  entries={entries}
                  live={live}
                  seen={seen}
                  sent={sent}
                  asked={requests}
                  resend={resend}
                />
              </Panel>
            )}
            {tab === "compare" && (
              <Panel name="compare">
                <Compare job={job} />
              </Panel>
            )}
          </div>
          <div className="shrink-0 border-t pt-2.5 empty:hidden">
            <Pinned requests={requests} entries={entries} elsewhere={job.authority === "lictory"} />
            {mode && tab !== "compare" && (
              <Composer
                job={job}
                mode={mode}
                draft={draft}
                field={field}
                onSent={() => {
                  setSent((n) => n + 1);
                  show("activity");
                }}
                showComments={() => show("review")}
              />
            )}
          </div>
        </div>
        {tab === "activity" && (
          <Progress job={job} entries={entries} review={() => show("review")} />
        )}
      </div>
      <Announcer job={job} requests={requests} />
    </div>
  );
}
const words: Record<
  Exclude<Action, "merge" | "approve" | "keep" | "source" | "take">,
  readonly [string, ReactNode]
> = {
  answer: ["Answer", null],
  resume: ["Resume", <CirclePlay key="i" aria-hidden />],
  retry: ["Try again", <RotateCw key="i" aria-hidden />],
  publish: ["Publish", <Upload key="i" aria-hidden />],
  finish: ["Finish", null],
  review: ["Review", null],
  sendBack: ["Send back", <MessageCircleReply key="i" aria-hidden />],
};

const Panel = ({ name, children }: { name: JobTab; children: ReactNode }) => (
  <div
    role="tabpanel"
    id={`panel-${name}`}
    aria-labelledby={`tab-${name}`}
    className="flex h-full min-h-0 flex-col"
  >
    {children}
  </div>
);
/** Stays as it was while another tab is open: the place in a long diff is hard to find again. */
function Kept({ shown, name, children }: { shown: boolean; name: string; children: ReactNode }) {
  const [opened, setOpened] = useState(shown);
  if (shown && !opened) setOpened(true);
  if (!opened) return null;
  return (
    <div
      role="tabpanel"
      id={`panel-${name}`}
      aria-labelledby={`tab-${name}`}
      inert={!shown}
      className={cn("absolute inset-0", !shown && "invisible")}
    >
      {children}
    </div>
  );
}

function Header({ job }: { job: JobDetail }) {
  useTitle(`${job.name} ${visibleText(job.title)}`);
  return (
    <header className="shrink-0 border-b px-4 pt-[env(safe-area-inset-top)] md:px-5">
      <div className="flex min-h-12 flex-wrap items-center gap-x-2.5 max-md:pb-2 md:flex-nowrap">
        <BackLink to="/" label="Back to work" />
        <span className="shrink-0 font-mono text-xs text-muted-foreground max-md:flex-1">
          {job.name}
        </span>
        <h1
          tabIndex={-1}
          className="min-w-0 text-sm font-semibold wrap-anywhere outline-none max-md:order-last max-md:w-full md:line-clamp-2 md:flex-1 md:py-2"
        >
          <span className="sr-only">{job.name} </span>
          {visibleText(job.title)}
        </h1>
        <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground tabular-nums">
          <Elapsed job={job} />
          {(job.usage.costMicroUsd ?? 0) > 0 && <span>{cost(job.usage.costMicroUsd)}</span>}
          {job.interactive && job.steps.includes("keepOpen") && (
            <span title="It ends when someone finishes it">Kept open</span>
          )}
          <StatusChip job={job} />
          <JobMenu key={job.generation} job={job} />
        </div>
      </div>
    </header>
  );
}
function Elapsed({ job }: { job: JobDetail }) {
  const now = useNow(job.startedAt !== null && job.endedAt === null);
  if (!job.startedAt) return null;
  const end = job.endedAt ? Date.parse(job.endedAt) : now;
  return (
    <span
      title={`Started ${fullTime(job.startedAt)}${job.endedAt ? `, ended ${fullTime(job.endedAt)}` : ""}`}
    >
      {duration(end - Date.parse(job.startedAt))}
    </span>
  );
}
function DoingNow({ doing }: { doing: NonNullable<ReturnType<typeof doingNow>> }) {
  const now = useNow(true);
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span className="shrink-0">{doing.words}</span>
      {doing.what && (
        <span className="min-w-0 truncate font-mono text-xs">{visibleText(doing.what)}</span>
      )}
      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
        {duration(now - Date.parse(doing.at))}
      </span>
    </span>
  );
}

function Tabs({
  tabs,
  value,
  onChange,
}: {
  tabs: readonly (readonly [JobTab, string])[];
  value: JobTab;
  onChange: (tab: JobTab) => void;
}) {
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const at = tabs.findIndex(([tab]) => tab === value);
    const next = (at + step + tabs.length) % tabs.length;
    onChange(tabs[next]![0]);
    (event.currentTarget.children[next] as HTMLElement).focus();
  };
  return (
    <div
      role="tablist"
      aria-label="Job"
      onKeyDown={move}
      className="flex shrink-0 gap-5 border-b px-4 md:px-5"
    >
      {tabs.map(([tab, label]) => (
        <button
          key={tab}
          type="button"
          role="tab"
          id={`tab-${tab}`}
          aria-selected={tab === value}
          aria-controls={`panel-${tab}`}
          tabIndex={tab === value ? 0 : -1}
          onClick={() => onChange(tab)}
          className="-mb-px h-9 border-b-2 border-transparent font-medium text-muted-foreground hover:text-foreground aria-selected:border-foreground aria-selected:text-foreground touch:h-10 forced-colors:border-0! forced-colors:aria-selected:border-b-4!"
        >
          {label}
        </button>
      ))}
    </div>
  );
}

/** Says aloud what a person has to know: a question, and how it ended. Not the work between them. */
function Announcer({ job, requests }: { job: JobDetail; requests: readonly RequestView[] }) {
  const [said, setSaid] = useState("");
  const asked = requests[0];
  const ended = job.endedAt !== null;
  const before = useRef({ asked: asked?.id, ended, generation: job.generation });
  const label = statusOf(job).label;
  useEffect(() => {
    const { current } = before;
    if (asked && asked.id !== current.asked)
      setSaid(`The agent asks: ${asked.title.slice(0, 240)}`);
    else if (ended && !current.ended) setSaid(`${job.name}: ${label}`);
    before.current = { asked: asked?.id, ended, generation: job.generation };
  }, [asked, ended, label, job.name, job.generation]);
  return (
    <p role="status" className="sr-only">
      {said}
    </p>
  );
}

function KeepButton({ job }: { job: JobDetail }) {
  const [asking, setAsking] = useState(false);
  const mine = job.peers.find((p) => p.id === job.id) ?? null;
  return (
    <>
      <Button variant="primary" onClick={() => setAsking(true)}>
        Keep this one
      </Button>
      <KeepConfirm job={job} peer={asking ? mine : null} onClose={() => setAsking(false)} />
    </>
  );
}

function JobMenu({ job }: { job: JobDetail }) {
  const [asking, setAsking] = useState(false);
  const [details, setDetails] = useState(false);
  const [again, setAgain] = useState(false);
  const has = (step: string) => job.steps.includes(step);
  const active = has("cancel");
  const steps = [
    ["hold", "Hold", <CirclePause key="i" aria-hidden />],
    ["resume", "Resume", <CirclePlay key="i" aria-hidden />],
    ["interrupt", "Interrupt", <CircleStop key="i" aria-hidden />],
    ["finish", "Finish", <CirclePlay key="i" aria-hidden />],
    ["retry", "Try again", <RotateCw key="i" aria-hidden />],
    ["publish", "Publish", <Upload key="i" aria-hidden />],
  ] as const;
  return (
    <>
      <Menu
        trigger={
          <IconButton label="Job actions" className="-mr-1.5">
            <Ellipsis aria-hidden />
          </IconButton>
        }
      >
        <MenuItem icon={<Info aria-hidden />} onSelect={() => setDetails(true)}>
          Details
        </MenuItem>
        <MenuItem icon={<Link2 aria-hidden />} onSelect={() => copy(location.href, "Link copied")}>
          Copy link
        </MenuItem>
        {has("openWorkspace") && (
          <MenuItem
            icon={<SquareArrowOutUpRight aria-hidden />}
            onSelect={() => openWorkspace(job.id)}
          >
            Open workspace
          </MenuItem>
        )}
        {has("keepOpen") && (
          <MenuItem
            icon={job.interactive ? <LockOpen aria-hidden /> : <Forever aria-hidden />}
            onSelect={() => keepOpen(job.id, !job.interactive)}
          >
            {job.interactive ? "Let it end by itself" : "Keep open"}
          </MenuItem>
        )}
        {steps.map(
          ([step, label, icon]) =>
            has(step) && (
              <MenuItem key={step} icon={icon} onSelect={() => takeStep(job.id, step)}>
                {label}
              </MenuItem>
            ),
        )}
        {has("retry") && (
          <MenuItem icon={<SlidersHorizontal aria-hidden />} onSelect={() => setAgain(true)}>
            Try again with…
          </MenuItem>
        )}
        {active && (
          <>
            <MenuLine />
            <MenuItem danger icon={<CircleSlash aria-hidden />} onSelect={() => setAsking(true)}>
              Cancel job
            </MenuItem>
          </>
        )}
      </Menu>
      <Dialog open={details} onClose={() => setDetails(false)} title="Details">
        <Details job={job} />
      </Dialog>
      {again && has("retry") && <Retry job={job} onClose={() => setAgain(false)} />}
      <Confirm
        open={asking && active && jobMachine.allows(job.state, "cancel")}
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
