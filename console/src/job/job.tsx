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
  Pencil,
  SquareArrowOutUpRight,
  Terminal,
  Upload,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { SignInLink } from "../fleet/sign-in-link.tsx";
import { api, Failure, read } from "../lib/api.ts";
import { cn } from "../lib/cn.ts";
import { cost, duration, fullTime, plural, visibleText, webLink } from "../lib/format.ts";
import { workedMs } from "../lib/worked.ts";
import { jobStateLabel } from "../lib/labels.ts";
import { createJobLog } from "../lib/job-log.ts";
import { openedByName, queries, useProjects, watchJob } from "../lib/queries.ts";
import { recall, remember } from "../lib/recall.ts";
import { useShortcuts } from "../lib/keys.ts";
import { useMe } from "../lib/session.ts";
import { useStore } from "../lib/store.ts";
import { createReader } from "../lib/transcript.ts";
import { ApproveButton, MergeButton } from "../review/decide.tsx";
import { commentsIn, draftOf } from "../review/draft.ts";
import { objections } from "../review/proof.tsx";
import { Review } from "../review/review.tsx";
import { standingOf, statusOf, type Action } from "../review/standing.ts";
import { canCheckOut, CheckOut, TakeAlong } from "../review/take-along.tsx";
import type { JobTab } from "../router.tsx";
import { retrying } from "../shell/new-job-state.ts";
import { on } from "../shell/shortcuts.ts";
import { BackLink, Page, PageLoading, useTitle } from "../shell/page.tsx";
import { useNow } from "../ui/bits.tsx";
import { Button, buttonClass, IconButton } from "../ui/button.tsx";
import { Confirm, Dialog } from "../ui/dialog.tsx";
import { FormDialog } from "../ui/form-dialog.tsx";
import { Field, TextInput } from "../ui/form.tsx";
import { Menu, MenuItem, MenuLine } from "../ui/menu.tsx";
import { Failed } from "../ui/states.tsx";
import { copy } from "../ui/toast.tsx";
import { StatusChip } from "./change-chip.tsx";
import { Composer, modeOf } from "./composer.tsx";
import { Details } from "./details.tsx";
import { NextOne } from "./next.tsx";
import { doingNow } from "./now.ts";
import { Pinned } from "./pinned.tsx";
import { Progress } from "./progress.tsx";
import { runNext, keepOpen, rename, sayAgain, takeStep } from "./steps.ts";
import { Transcript } from "./transcript.tsx";
import { openWorkspace } from "./workspace.ts";

const route = getRouteApi("/jobs/$jobId");
const none: readonly RequestView[] = [];

export function JobPage() {
  const { jobId } = route.useParams();
  const { data: job, error, refetch } = useQuery(queries.job(jobId));
  const { me } = useMe();
  const { ready } = useProjects();
  const navigate = route.useNavigate();
  useEffect(() => {
    if (job && openedByName(jobId, job))
      void navigate({ params: { jobId: job.id }, search: true, replace: true });
  }, [job, jobId, navigate]);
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
  job.endedAt && job.state !== "canceled" && (job.change.state !== "none" || job.summary)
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
  const sentComments = useMemo(
    () => entries.flatMap((e) => (e.kind === "person" ? commentsIn(e.text, e.key) : [])),
    [entries],
  );
  const { data: requests = none } = useQuery(queries.requests(id));

  const navigate = route.useNavigate();
  const { view } = route.useSearch();
  // Chosen once: a page must not change under a reader because the job ended.
  const [start] = useState(() => firstTab(job));
  const tab = view ?? start;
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
  useShortcuts({ m: on(() => field.current?.focus()) });
  useEffect(() => {
    if (retrying.get() !== id) return;
    retrying.set(null);
    field.current?.focus();
  }, [id]);
  const live = job.endedAt === null && job.startedAt !== null;

  const run: Record<Plain, () => unknown> = {
    resume: () => takeStep(id, "resume"),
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
  // Nobody decides about a change without seeing it. Trying again has its form at the bottom.
  const actions = [
    ...new Set(
      [standing.action, standing.second].map((a) =>
        tab !== "review" && (a === "merge" || a === "approve") ? "review" : a,
      ),
    ),
  ].filter(
    (a) => a && a !== "answer" && a !== "retry" && !(a === "review" && tab === "review"),
  ) as Action[];
  /** What stands under Needs you on Work looks the same here. */
  const waits =
    actions[0] === "review"
      ? standing.action !== "review" || standing.second === "take"
      : actions[0] === "sendBack" || actions[0] === "publish";
  const button = (action: Action, i: number) => {
    const variant = i > 0 ? "secondary" : waits ? "decide" : "primary";
    switch (action) {
      case "merge":
        return <MergeButton key={action} job={job} main={i === 0} />;
      case "approve":
        return <ApproveButton key={action} job={job} main={i === 0} />;
      case "take":
        return <TakeAlong key={action} job={job} main={i === 0} />;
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
        const [label, icon] = words[action as Plain];
        return (
          <Button key={action} variant={variant} onClick={run[action as Plain]}>
            {icon}
            {label}
          </Button>
        );
      }
    }
  };
  // Beside what speaks for the change and what is open, the decision stands once.
  const weighed = tab === "review" && job.state === "completed";
  const asks = requests.length > 0 && job.authority === "shift";
  const doing = live && !job.openRequests && !job.wait ? doingNow(entries) : null;
  const { data: diff } = useQuery(queries.diff(id));
  const files = diff?.files.length ?? 0;
  const tabs: readonly (readonly [JobTab, string])[] = [
    ["review", files ? `Review · ${plural(files, "file")}` : "Review"],
    ["activity", "Activity"],
  ];
  return (
    <div data-job-page className="flex h-full min-h-0 flex-col short:overflow-y-auto">
      <Header job={job} offered={actions} />
      <div className="flex shrink-0 justify-between border-b px-4 md:px-5">
        <Tabs tabs={tabs} value={tab} onChange={show} />
        <NextOne jobId={id} />
      </div>
      {/* Below the tabs, and there as long as the job is on: nothing moves when its state changes. */}
      {(standing.text || job.endedAt === null) && !weighed && (
        <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b bg-tray px-4 py-2 md:px-5">
          <p className="min-w-0 flex-[1_1_16rem] wrap-anywhere">
            {doing ? (
              <DoingNow doing={doing} />
            ) : (
              visibleText(standing.text) || jobStateLabel[job.state]
            )}
          </p>
          <SignInLink wait={job.wait} />
          {actions.length > 0 && <div className="flex gap-2">{actions.map(button)}</div>}
        </div>
      )}
      {/* Zoomed far in, the page scrolls: a transcript of no height helps nobody. */}
      <div className="flex min-h-0 flex-1 short:h-96 short:flex-none">
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="relative min-h-0 flex-1">
            <Kept shown={tab === "review"} name="review">
              <Review
                job={job}
                person={person}
                draft={mode ? draft : null}
                sent={sentComments}
                shown={weighed ? actions : []}
                text={weighed ? standing.text : ""}
                active={tab === "review"}
              >
                {weighed && actions.map(button)}
              </Review>
            </Kept>
            {tab === "activity" && (
              <Panel name="activity">
                <h2 className="sr-only">Activity</h2>
                {job.detailsRemovedAt && (
                  <p className="border-b px-4 py-3 text-muted-foreground md:px-5">
                    Its task, transcript and diffs were deleted on {fullTime(job.detailsRemovedAt)},
                    as your organization has set.
                  </p>
                )}
                <Transcript
                  jobId={job.id}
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
          </div>
          <div className="shrink-0 border-t pt-2.5 empty:hidden">
            <Pinned requests={requests} elsewhere={job.authority === "lictory"} />
            {mode && (
              <Composer
                job={job}
                mode={mode}
                draft={draft}
                field={field}
                waits={asks}
                onSent={() => {
                  setSent((n) => n + 1);
                  show("activity");
                }}
                showComments={() => show("review")}
              />
            )}
          </div>
        </div>
        {tab === "activity" && <Progress entries={entries} />}
      </div>
      <Announcer job={job} requests={requests} />
    </div>
  );
}
type Plain = Exclude<Action, "merge" | "approve" | "source" | "take" | "answer" | "retry">;
const words: Record<Plain, readonly [string, ReactNode]> = {
  resume: ["Resume", <CirclePlay key="i" aria-hidden />],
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

function Header({ job, offered }: { job: JobDetail; offered: readonly Action[] }) {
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
          {job.interactive && job.actions.includes("keepOpen") && (
            <span title="It ends when someone finishes it">Kept open</span>
          )}
          <StatusChip job={job} />
          <JobMenu key={job.generation} job={job} offered={offered} />
        </div>
      </div>
    </header>
  );
}
function Elapsed({ job }: { job: JobDetail }) {
  const now = useNow(job.attempts.some((a) => a.startedAt && !a.endedAt));
  if (!job.startedAt) return null;
  const worked = workedMs(job.attempts, now);
  return (
    <span
      title={`Started ${fullTime(job.startedAt)}${job.endedAt ? `, ended ${fullTime(job.endedAt)}` : ""}`}
    >
      {duration(worked)}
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
    <div role="tablist" aria-label="Job" onKeyDown={move} className="flex gap-5">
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
  const label = statusOf(job).label;
  const waits = job.state === "waiting";
  const before = useRef({ asked: asked?.id, label, waits });
  useEffect(() => {
    const { current } = before;
    if (asked && asked.id !== current.asked)
      setSaid(`The agent asks: ${asked.title.slice(0, 240)}`);
    else if (waits && !current.waits) setSaid(`${job.name}: the agent waits for a message`);
    else if (ended && label !== current.label) setSaid(`${job.name}: ${label}`);
    before.current = { asked: asked?.id, label, waits };
  }, [asked, ended, label, waits, job.name]);
  return (
    <p role="status" className="sr-only">
      {said}
    </p>
  );
}

function Rename({ job, onClose }: { job: JobDetail; onClose: () => void }) {
  const [title, setTitle] = useState(job.title);
  return (
    <FormDialog
      title={`Rename ${job.name}`}
      action="Rename"
      ready={title.trim() !== ""}
      onClose={onClose}
      run={async () => {
        await rename(job.id, title);
        onClose();
      }}
    >
      <Field label="Name">
        {(wiring) => (
          <TextInput
            wiring={wiring}
            autoFocus
            required
            maxLength={200}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
        )}
      </Field>
    </FormDialog>
  );
}
function JobMenu({ job, offered }: { job: JobDetail; offered: readonly Action[] }) {
  const [asking, setAsking] = useState(false);
  const [details, setDetails] = useState(false);
  const [checkingOut, setCheckingOut] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const origin = useProjects().byId(job.projectId)?.repository.cloneUrl;
  const has = (step: JobDetail["steps"][number]) => job.steps.includes(step);
  const active = has("cancel");
  const steps = [
    ["hold", "Hold", <CirclePause key="i" aria-hidden />],
    ["resume", "Resume", <CirclePlay key="i" aria-hidden />],
    ["finish", "Finish", <CircleStop key="i" aria-hidden />],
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
        {job.actions.includes("rename") && (
          <MenuItem icon={<Pencil aria-hidden />} onSelect={() => setRenaming(true)}>
            Rename…
          </MenuItem>
        )}
        {canCheckOut(job, origin) && (
          <MenuItem icon={<Terminal aria-hidden />} onSelect={() => setCheckingOut(true)}>
            Check out…
          </MenuItem>
        )}
        {job.actions.includes("openWorkspace") && (
          <MenuItem
            icon={<SquareArrowOutUpRight aria-hidden />}
            onSelect={() => openWorkspace(job.id)}
          >
            Open workspace
          </MenuItem>
        )}
        {job.actions.includes("runNext") && (
          <MenuItem
            icon={<CirclePlay aria-hidden />}
            onSelect={() => runNext(job.id, !job.runNext)}
          >
            {job.runNext ? "Undo run next" : "Run next"}
          </MenuItem>
        )}
        {job.actions.includes("keepOpen") && (
          <MenuItem
            icon={job.interactive ? <LockOpen aria-hidden /> : <Forever aria-hidden />}
            onSelect={() => keepOpen(job.id, !job.interactive)}
          >
            {job.interactive ? "Let it end by itself" : "Keep open"}
          </MenuItem>
        )}
        {steps.map(
          ([step, label, icon]) =>
            has(step) &&
            !offered.includes(step as Action) && (
              <MenuItem key={step} icon={icon} onSelect={() => takeStep(job.id, step)}>
                {label}
              </MenuItem>
            ),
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
      {renaming && <Rename job={job} onClose={() => setRenaming(false)} />}
      {checkingOut && <CheckOut job={job} onClose={() => setCheckingOut(false)} />}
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
