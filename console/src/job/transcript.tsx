import type { RequestView } from "@lictory/shift-contracts/api";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ArrowDown,
  Bot,
  Brain,
  Check,
  ChevronRight,
  CircleAlert,
  Clock,
  ListTodo,
  MessageSquare,
  Paperclip,
  Pencil,
  SquareTerminal,
  Wrench,
  X,
} from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cn } from "../lib/cn.ts";
import { toEnd as showEnd } from "../lib/focus.ts";
import { visibleText, clock, fullTime } from "../lib/format.ts";
import type { JobLog } from "../lib/job-log.ts";
import { useStore } from "../lib/store.ts";
import {
  layOut,
  requestKey,
  summarize,
  type Entry,
  type Row,
  type Step,
} from "../lib/transcript.ts";
import { Avatar } from "../ui/bits.tsx";
import { Button } from "../ui/button.tsx";
import { Failed, RowsLoading } from "../ui/states.tsx";
import { planSteps } from "@lictory/shift-contracts/evidence";
import { markWords, parsePatch } from "../review/diff.ts";
import { FileDiff } from "../review/file-diff.tsx";
import { JobFiles } from "./files.tsx";
import { Markdown } from "./markdown.tsx";
import { Working } from "./state-icon.tsx";

const NEAR_END = 80;
/** One job's log as a conversation. Only what is near the viewport is in the page. */
export function Transcript({
  jobId,
  log,
  entries,
  live,
  seen,
  sent,
  asked,
  resend,
}: {
  jobId: string;
  log: JobLog;
  entries: readonly Entry[];
  /** The agent still works, so the last group stays open and new rows are expected. */
  live: boolean;
  /** The last event of the reader's visit before this one. */
  seen: number | undefined;
  /** Goes up with each message this person sends: they want to see it land. */
  sent: number;
  /** Open requests. They stand above the composer, so here they are only a line. */
  asked: readonly RequestView[];
  /** Null: this person cannot send a message. */
  resend: ((text: string) => Promise<unknown>) | null;
}) {
  const { ready, complete, loadingOlder, error } = useStore(log.state);
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  const toggle = useCallback(
    (key: string) =>
      setToggled((all) => {
        const next = new Set(all);
        if (!next.delete(key)) next.add(key);
        return next;
      }),
    [],
  );
  const rows = useMemo(
    () => layOut(entries, { live, toggled, ...(seen !== undefined && { seen }) }),
    [entries, live, toggled, seen],
  );

  const open = useMemo(() => new Set(asked.map((r) => requestKey(r.generation, r.id))), [asked]);
  /** For an answer, or said after the agent asked: it gets that once everything is answered. */
  const waits = (entry: Entry) =>
    entry.kind === "request"
      ? open.has(entry.requestKey)
      : entry.kind === "person" && !!entry.held && asked.some((r) => r.createdAt < entry.at);

  const scroller = useRef<HTMLDivElement>(null);
  const [atEnd, setAtEnd] = useState(true);
  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    getItemKey: (i) => rows[i]!.key,
    estimateSize: (i) => sizeOf(rows[i]!),
    overscan: 12,
    paddingStart: 24,
    paddingEnd: 24,
    anchorTo: "end",
    followOnAppend: true,
    scrollEndThreshold: NEAR_END,
  });
  // Rows get their real height only when they are in the page, so the end moves on the way there.
  const toEnd = useCallback(() => {
    let tries = 12;
    const step = () => {
      virtual.scrollToEnd({ behavior: "auto" });
      const box = scroller.current;
      if (box && box.scrollHeight - box.scrollTop - box.clientHeight > 2 && tries--)
        requestAnimationFrame(step);
    };
    step();
  }, [virtual]);
  const started = useRef(false);
  const awaited = useRef(false);
  useEffect(() => {
    if (sent) awaited.current = true;
  }, [sent]);
  useLayoutEffect(() => {
    if (!rows.length || (started.current && !awaited.current)) return;
    started.current = true;
    awaited.current = false;
    toEnd();
  }, [rows.length, toEnd]);

  const items = virtual.getVirtualItems();
  const top = items[0]?.index ?? 0;
  useEffect(() => {
    if (ready && started.current && top < 15 && !complete && !loadingOlder && !error)
      void log.loadOlder();
  }, [top, ready, complete, loadingOlder, error, log]);

  if (!ready)
    return error ? (
      <Failed error={error} retry={log.refresh} />
    ) : (
      <RowsLoading rows={6} label="Loading the transcript" />
    );
  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={scroller}
        tabIndex={0}
        role="region"
        aria-label="Transcript"
        onScroll={(e) => {
          const { scrollHeight, scrollTop, clientHeight } = e.currentTarget;
          setAtEnd(scrollHeight - scrollTop - clientHeight < NEAR_END);
        }}
        className="h-full overflow-y-auto overscroll-contain focus-inset [overflow-anchor:none]"
      >
        <div
          className="relative mx-auto w-full max-w-3xl"
          style={{ height: virtual.getTotalSize() }}
        >
          {loadingOlder && (
            <p
              role="status"
              className="absolute inset-x-0 top-1 text-center text-xs text-muted-foreground"
            >
              Loading earlier…
            </p>
          )}
          {items.map((item) => {
            const row = rows[item.index]!;
            return (
              <div
                key={item.key}
                data-index={item.index}
                ref={virtual.measureElement}
                className="absolute inset-x-0 top-0 px-4 md:px-6"
                style={{ transform: `translateY(${item.start}px)` }}
              >
                <RowView
                  jobId={jobId}
                  row={row}
                  open={row.type === "entry" ? waits(row.entry) : toggled.has(row.key)}
                  toggle={toggle}
                  resend={resend}
                />
              </div>
            );
          })}
        </div>
      </div>
      {!atEnd && (
        <Button
          size="sm"
          className="appear absolute bottom-3 left-1/2 -translate-x-1/2 bg-popover! shadow-panel!"
          onClick={toEnd}
        >
          <ArrowDown aria-hidden />
          Latest
        </Button>
      )}
      {error !== null && (
        <div className="absolute inset-x-0 top-2 flex justify-center">
          <Button size="sm" onClick={log.refresh} className="bg-popover! shadow-panel!">
            <CircleAlert aria-hidden />
            Could not load everything. Try again
          </Button>
        </div>
      )}
    </div>
  );
}

function sizeOf(row: Row): number {
  if (row.type !== "entry") return row.type === "seen" ? 36 : 32;
  if (row.entry.kind === "marker" || row.entry.kind === "deed") return 36;
  if (row.entry.kind === "handed") return 212;
  const text = "text" in row.entry ? row.entry.text : row.entry.title;
  return 56 + Math.ceil(text.length / 95) * 24;
}

const RowView = memo(function RowView({
  jobId,
  row,
  open,
  toggle,
  resend,
}: {
  jobId: string;
  row: Row;
  /** Unfolded, or still waiting: a request for its answer, a message for the agent. */
  open: boolean;
  toggle: (key: string) => void;
  resend: ((text: string) => Promise<unknown>) | null;
}) {
  if (row.type === "seen")
    return (
      <p className="flex items-center gap-3 py-2 text-xs font-medium text-ring">
        <span className="h-px flex-1 bg-current opacity-40" aria-hidden />
        Since you last looked
        <span className="h-px flex-1 bg-current opacity-40" aria-hidden />
      </p>
    );
  if (row.type === "group")
    return <GroupHeader row={row} open={open} toggle={() => toggle(row.key)} />;
  if (row.type === "step") return <StepRow row={row} open={open} toggle={() => toggle(row.key)} />;
  return <EntryView jobId={jobId} entry={row.entry} open={open} resend={resend} />;
});

function GroupHeader({
  row,
  open,
  toggle,
}: {
  row: Extract<Row, { type: "group" }>;
  open: boolean;
  toggle: () => void;
}) {
  const { text, failed } = summarize(row.steps);
  const hidden = row.steps.length - row.shown;
  return (
    <div className={cn("pt-1", !row.shown && "pb-2")}>
      <button
        type="button"
        aria-expanded={open}
        onClick={toggle}
        className="-ml-1.5 flex min-h-7 max-w-full items-center gap-2 rounded-md px-1.5 text-left text-muted-foreground transition-colors hover:text-foreground touch:min-h-10"
      >
        <ChevronRight
          className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")}
          aria-hidden
        />
        {row.from && (
          <span className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-foreground">
            <Bot className="size-3.5" aria-hidden />
            {visibleText(row.from)}
          </span>
        )}
        <span className="truncate">
          {row.live && !open && hidden > 0
            ? `${hidden} earlier ${hidden === 1 ? "step" : "steps"}`
            : text}
        </span>
        {failed > 0 && <span className="shrink-0 text-xs text-destructive">{failed} failed</span>}
      </button>
    </div>
  );
}

const stepIcons = {
  command: SquareTerminal,
  tool: Wrench,
  thinking: Brain,
  files: Pencil,
  subagent: Bot,
  said: MessageSquare,
};
const inputText = (input: unknown) =>
  typeof input === "string" ? input : JSON.stringify(input, null, 2);
/** The part of a tool's input that says what it is about. */
const about = (input: unknown): string | null => {
  if (typeof input === "string") return input;
  if (!input || typeof input !== "object") return null;
  const found = ["file_path", "path", "pattern", "query", "url", "command", "description"]
    .map((key) => (input as Record<string, unknown>)[key])
    .find((value) => typeof value === "string");
  return (found as string | undefined) ?? null;
};

function StepRow({
  row: { step, last },
  open,
  toggle,
}: {
  row: Extract<Row, { type: "step" }>;
  open: boolean;
  toggle: () => void;
}) {
  const Icon = stepIcons[step.kind];
  const more = Boolean(
    step.output ||
    step.input !== undefined ||
    step.diff ||
    step.title.includes("\n") ||
    step.kind === "command" ||
    (step.files && step.files.length > 1),
  );
  const totals = step.files?.reduce<readonly [number, number]>(
    ([added, removed], f) => [added + (f.additions ?? 0), removed + (f.deletions ?? 0)],
    [0, 0],
  );
  const side = step.kind === "tool" ? about(step.input) : null;
  const line = (
    <>
      <Icon className="size-3.5 shrink-0" aria-hidden />
      <span
        className={cn(
          "min-w-0 truncate",
          step.kind === "command" || step.kind === "files" ? "font-mono text-xs" : "",
          step.kind !== "thinking" && "text-foreground",
        )}
      >
        {visibleText(step.title.split("\n")[0]!)}
      </span>
      {side && <span className="min-w-0 truncate font-mono text-xs">{visibleText(side)}</span>}
      {totals && totals[0] + totals[1] > 0 && (
        <span className="shrink-0 font-mono text-xs tabular-nums">
          <span className="text-success">+{totals[0]}</span>{" "}
          <span className="text-destructive">−{totals[1]}</span>
        </span>
      )}
      {step.status === "running" && (
        <>
          <Working className="size-3 shrink-0 text-ring" />
          <span className="sr-only">Running</span>
        </>
      )}
      {step.status === "failed" && (
        <span className="shrink-0 text-xs text-destructive">
          {step.exitCode ? `Exit ${step.exitCode}` : "Failed"}
        </span>
      )}
      {step.allowed && (
        <span className="min-w-0 truncate text-xs" title={fullTime(step.allowed.at)}>
          {step.allowed.yes ? "allowed" : "denied"} by {step.allowed.by}
        </span>
      )}
    </>
  );
  const lineClass =
    "flex min-h-7 w-full min-w-0 items-center gap-2 text-left text-muted-foreground touch:min-h-9";
  return (
    <div className={cn("ml-[3px] border-l pl-4", last && "mb-2")}>
      {more ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={toggle}
          className={cn(
            lineClass,
            "group -ml-1.5 w-[calc(100%+0.375rem)] rounded-md px-1.5 hover:bg-muted/70",
          )}
        >
          {line}
          <ChevronRight
            className={cn(
              "ml-auto size-3.5 shrink-0 opacity-0 transition-[opacity,rotate] group-hover:opacity-100 group-focus-visible:opacity-100",
              open && "rotate-90 opacity-100",
            )}
            aria-hidden
          />
        </button>
      ) : (
        <p className={lineClass}>{line}</p>
      )}
      {open && more && <StepDetail step={step} />}
    </div>
  );
}
function StepDetail({ step }: { step: Step }) {
  if (step.kind === "thinking" || step.kind === "said")
    return (
      <Markdown
        text={step.output!}
        className="pb-2 pl-5.5 text-[0.8125rem]! leading-5! text-muted-foreground"
      />
    );
  if (step.diff) return <Edits diff={step.diff} path={step.files?.[0]?.path ?? ""} />;
  if (step.files && !step.output)
    return (
      <ul className="space-y-0.5 pb-2 pl-5.5 font-mono text-xs">
        {step.files.map((f) => (
          <li key={f.path} className="flex gap-3">
            <span className="min-w-0 wrap-anywhere" title={visibleText(f.path)}>
              {visibleText(f.path)}
            </span>
            <span className="shrink-0 text-muted-foreground">
              {f.kind === "add"
                ? "new"
                : f.kind === "modify"
                  ? ""
                  : f.kind === "delete"
                    ? "deleted"
                    : "renamed"}
            </span>
            {f.additions !== undefined && (
              <span className="ml-auto shrink-0 tabular-nums">
                <span className="text-success">+{f.additions}</span>{" "}
                <span className="text-destructive">−{f.deletions ?? 0}</span>
              </span>
            )}
          </li>
        ))}
      </ul>
    );
  return (
    <div className="mb-2 ml-5.5 overflow-hidden rounded-lg bg-code font-mono text-xs leading-5 shadow-edge">
      {(step.input !== undefined || step.title.includes("\n") || step.kind === "command") && (
        <pre
          tabIndex={0}
          aria-label="Input"
          className="max-h-48 overflow-auto border-b px-3 py-2 whitespace-pre-wrap break-words text-muted-foreground last:border-0"
        >
          {visibleText(step.input === undefined ? step.title : inputText(step.input))}
        </pre>
      )}
      {step.output && (
        <pre
          ref={step.status === "failed" ? showEnd : undefined}
          tabIndex={0}
          aria-label="Output"
          className="max-h-80 overflow-auto px-3 py-2 whitespace-pre-wrap break-words"
        >
          {visibleText(step.output)}
        </pre>
      )}
    </div>
  );
}

/** What one edit changed. The whole change is in the review. */
function Edits({ diff, path }: { diff: string; path: string }) {
  const parts = useMemo(
    () =>
      diff
        .split(/^(?=diff --git )/m)
        .map((patch) => ({
          path: /^diff --git .* b\/(.+)$/m.exec(patch)?.[1] ?? path,
          hunks: markWords(parsePatch(patch)),
        }))
        .filter((part) => part.hunks.length),
    [diff, path],
  );
  return (
    <div
      tabIndex={0}
      role="region"
      aria-label="Edit"
      className="mb-2 ml-5.5 max-h-96 overflow-auto rounded-lg bg-card shadow-edge"
    >
      {parts.map((part, i) => (
        <div key={i}>
          {parts.length > 1 && (
            <p className="border-b px-3 py-1.5 font-mono text-xs wrap-anywhere">
              {visibleText(part.path)}
            </p>
          )}
          <FileDiff path={part.path} hunks={part.hunks} />
        </div>
      ))}
    </div>
  );
}

const At = ({ at }: { at: string }) => (
  <time dateTime={at} title={fullTime(at)} className="text-xs text-muted-foreground tabular-nums">
    {clock(at)}
  </time>
);
const From = ({ name }: { name: string | undefined }) =>
  name ? (
    <p className="mb-1 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
      <Bot className="size-3.5" aria-hidden />
      {visibleText(name)}
    </p>
  ) : null;
const markerTone = {
  neutral: "",
  danger: "text-destructive",
  success: "text-success",
  warning: "text-foreground",
};
const decided = {
  approve: "Allowed",
  deny: "Denied",
} as Record<string, string>;
function EntryView({
  jobId,
  entry,
  open,
  resend,
}: {
  jobId: string;
  entry: Exclude<Entry, Step>;
  open: boolean;
  resend: ((text: string) => Promise<unknown>) | null;
}) {
  switch (entry.kind) {
    case "person":
      return (
        <div className="flex flex-col items-end py-3">
          <div className="mb-1 flex items-center gap-2 text-xs">
            <Avatar name={entry.by} />
            <span className="font-medium">{entry.by}</span>
            <At at={entry.at} />
          </div>
          <div className="max-w-[88%] rounded-xl rounded-tr-sm bg-muted px-3.5 py-2.5">
            <Markdown text={entry.text} />
            {entry.files && entry.files.length > 0 && (
              <ul aria-label="Attachments" className="mt-1.5 space-y-0.5 text-xs">
                {entry.files.map((name, i) => (
                  <li key={i} className="flex items-center gap-1.5 text-muted-foreground">
                    <Paperclip className="size-3 shrink-0" aria-hidden />
                    <span className="min-w-0 truncate">{visibleText(name)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          {open && (
            <p className="mt-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
              <Clock className="size-3.5 shrink-0" aria-hidden />
              Read after the answer
            </p>
          )}
          {entry.lost && (
            <div className="mt-1.5 flex max-w-[88%] items-center gap-2 text-xs">
              <CircleAlert className="size-3.5 shrink-0 text-destructive" aria-hidden />
              <p className="min-w-0 text-destructive wrap-anywhere">
                Not delivered. {visibleText(entry.lost.why)}
              </p>
              {resend && !entry.lost.again && (
                <Button size="sm" onClick={() => resend(entry.text)}>
                  Send again
                </Button>
              )}
            </div>
          )}
        </div>
      );
    case "deed":
      return (
        <p className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
          <Avatar name={entry.by} />
          <span className="shrink-0">
            <span className="font-medium text-foreground">{entry.by}</span> {entry.did}
          </span>
          {entry.about && (
            <span className="min-w-0 truncate font-mono" title={visibleText(entry.about)}>
              {visibleText(entry.about.split("\n")[0]!)}
            </span>
          )}
          {entry.failed && <span className="shrink-0 text-destructive">Failed</span>}
          <span className="h-px min-w-6 flex-1 bg-border" aria-hidden />
          <At at={entry.at} />
        </p>
      );
    case "agent":
      return (
        <div className="py-2.5">
          {entry.from ? <From name={entry.from} /> : <h3 className="sr-only">The agent</h3>}
          <Markdown text={entry.text} />
        </div>
      );
    case "handed":
      return (
        <section aria-label="Files from the agent" className="py-2.5">
          <JobFiles jobId={jobId} files={entry.files} />
        </section>
      );
    case "plan":
      return (
        <section
          aria-label="Plan"
          className={cn(
            "my-2.5 rounded-xl px-4 py-3 shadow-edge",
            // It stands beside the transcript, always as it is now.
            !entry.from && planSteps(entry.text).length > 0 && "lg:hidden",
          )}
        >
          <p className="mb-1.5 flex items-center gap-2 text-xs font-semibold text-muted-foreground">
            <ListTodo className="size-3.5" aria-hidden />
            Plan
          </p>
          <Markdown text={entry.text} className="text-[0.8125rem]!" />
        </section>
      );
    case "error":
      return (
        <div className="my-2.5 flex gap-2.5 rounded-xl px-4 py-3 tone [--tone:var(--destructive)]">
          <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <div className="min-w-0 break-words whitespace-pre-wrap">
            {entry.text}
            {entry.detail && (
              <details className="text-xs text-muted-foreground">
                <summary className="cursor-pointer">Details</summary>
                <pre className="wrap-anywhere whitespace-pre-wrap">{visibleText(entry.detail)}</pre>
              </details>
            )}
          </div>
        </div>
      );
    case "marker":
      return (
        <p className="flex items-center gap-3 py-2 text-xs text-muted-foreground">
          <span className={cn("min-w-0 break-words", markerTone[entry.tone])}>{entry.text}</span>
          <span className="h-px min-w-6 flex-1 bg-border" aria-hidden />
          <At at={entry.at} />
        </p>
      );
    case "request": {
      const { answer } = entry;
      if (open)
        return (
          <p className="flex items-center gap-3 py-2 text-xs text-warning">
            <span className="min-w-0 truncate">Asks: {visibleText(entry.title)}</span>
            <span className="h-px min-w-6 flex-1 bg-border" aria-hidden />
            <At at={entry.at} />
          </p>
        );
      const Icon = !answer ? Clock : answer.decision === "deny" ? X : Check;
      if (entry.permission && answer) {
        const what = visibleText(entry.code ?? entry.title);
        const [first = what] = what.split("\n");
        return (
          <div className="py-2 text-xs text-muted-foreground">
            <p className="flex items-center gap-2">
              <Icon className="size-3.5 shrink-0" aria-hidden />
              <span className="shrink-0">
                {answer.decision === "deny" ? "Denied" : "Allowed"} by {answer.by}
              </span>
              <span className="min-w-0 truncate font-mono text-foreground" title={what}>
                {first}
              </span>
              <span className="h-px min-w-6 flex-1 bg-border" aria-hidden />
              <At at={answer.at} />
            </p>
            {what !== first && (
              <details className="pl-5.5">
                <summary className="cursor-pointer">Show all</summary>
                <pre className="font-mono wrap-anywhere whitespace-pre-wrap">{what}</pre>
              </details>
            )}
            {answer.words && (
              <p className="pl-5.5 whitespace-pre-wrap wrap-anywhere text-foreground">
                {visibleText(answer.words)}
              </p>
            )}
          </div>
        );
      }
      return (
        <section
          aria-label={`Request: ${visibleText(entry.title)}`}
          className="my-2.5 rounded-xl px-4 py-3 shadow-edge"
        >
          <div className="flex items-start gap-2.5">
            <Icon
              className={cn(
                "mt-0.5 size-4 shrink-0",
                !answer
                  ? "text-muted-foreground"
                  : answer.decision === "deny"
                    ? "text-destructive"
                    : "text-success",
              )}
              aria-hidden
            />
            <div className="min-w-0 flex-1 space-y-1.5">
              <From name={entry.from} />
              {!entry.code?.startsWith(entry.title.replace(/…$/, "")) && (
                <p className="font-medium whitespace-pre-wrap wrap-anywhere">
                  {visibleText(entry.title)}
                </p>
              )}
              {entry.detail && (
                <p className="whitespace-pre-wrap wrap-anywhere text-muted-foreground">
                  {visibleText(entry.detail)}
                </p>
              )}
              {entry.code && (
                <pre
                  tabIndex={0}
                  aria-label="Command"
                  className="max-h-60 overflow-auto rounded-md bg-code px-3 py-2 font-mono text-xs leading-5 whitespace-pre-wrap wrap-anywhere shadow-edge"
                >
                  {visibleText(entry.code)}
                </pre>
              )}
              {answer?.words && (
                <p className="whitespace-pre-wrap wrap-anywhere">{visibleText(answer.words)}</p>
              )}
              <p className="text-xs text-muted-foreground">
                {answer ? (
                  <>
                    {decided[answer.decision] ?? "Answered"} by {answer.by} · <At at={answer.at} />
                  </>
                ) : (
                  "No longer open"
                )}
              </p>
            </div>
          </div>
        </section>
      );
    }
  }
}
