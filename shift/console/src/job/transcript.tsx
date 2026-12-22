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
  Flag,
  ListTodo,
  Paperclip,
  Pencil,
  SquareTerminal,
  Wrench,
  X,
} from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cn } from "../lib/cn.ts";
import { visibleText, clock, fullTime } from "../lib/format.ts";
import type { JobLog } from "../lib/job-log.ts";
import { useStore } from "../lib/store.ts";
import {
  createReader,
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
import { RequestAnswer } from "../work/request-card.tsx";
import { Markdown } from "./markdown.tsx";
import { Working } from "./state-icon.tsx";

const NEAR_END = 80;
/** One job's log as a conversation. Only what is near the viewport is in the page. */
export function Transcript({
  log,
  task,
  live,
  requests,
}: {
  log: JobLog;
  task: string;
  /** The agent still works, so the last group stays open and new rows are expected. */
  live: boolean;
  requests: readonly RequestView[];
}) {
  const { events, ready, complete, loadingOlder, error } = useStore(log.state);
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
  const [reader] = useState(() => createReader(task));
  const entries = useMemo(() => reader(events), [reader, events]);
  const rows = useMemo(() => layOut(entries, { live, toggled }), [entries, live, toggled]);
  const open = useMemo(
    () => new Map(requests.map((r) => [requestKey(r.generation, r.externalId), r])),
    [requests],
  );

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
  const started = useRef(false);
  useLayoutEffect(() => {
    if (started.current || !rows.length) return;
    started.current = true;
    virtual.scrollToEnd();
  }, [rows.length, virtual]);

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
                  row={row}
                  open={
                    row.type === "step"
                      ? toggled.has(row.key)
                      : row.type === "group" && toggled.has(row.key)
                  }
                  toggle={toggle}
                  request={
                    row.type === "entry" && row.entry.kind === "request"
                      ? open.get(row.entry.requestKey)
                      : undefined
                  }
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
          onClick={() => virtual.scrollToEnd({ behavior: "auto" })}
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
      <Announcer entries={entries} />
    </div>
  );
}

function sizeOf(row: Row): number {
  if (row.type !== "entry") return 32;
  if (row.entry.kind === "marker" || row.entry.kind === "deed") return 36;
  const text = "text" in row.entry ? row.entry.text : row.entry.title;
  return 56 + Math.ceil(text.length / 95) * 24;
}

/** Says new messages aloud, one at a time and not the noise between them. */
function Announcer({ entries }: { entries: readonly Entry[] }) {
  const last = entries.findLast(
    (e) => e.kind === "agent" || e.kind === "request" || e.kind === "error",
  );
  const first = useRef(last?.key);
  const [words, setWords] = useState("");
  const text = last && ("text" in last ? last.text : last.title);
  useEffect(() => {
    if (!last || last.key === first.current || !text) return;
    // A message that is still being written is read once it rests.
    const timer = setTimeout(() => {
      first.current = last.key;
      const cut = text.length > 240 ? `${text.slice(0, 240)}…` : text;
      setWords(last.kind === "request" ? `The agent asks: ${cut}` : cut);
    }, 1200);
    return () => clearTimeout(timer);
  }, [last, text]);
  return (
    <p role="status" className="sr-only">
      {words}
    </p>
  );
}

const RowView = memo(function RowView({
  row,
  open,
  toggle,
  request,
}: {
  row: Row;
  open: boolean;
  toggle: (key: string) => void;
  request: RequestView | undefined;
}) {
  if (row.type === "group")
    return <GroupHeader row={row} open={open} toggle={() => toggle(row.key)} />;
  if (row.type === "step") return <StepRow row={row} open={open} toggle={() => toggle(row.key)} />;
  return <EntryView entry={row.entry} request={request} />;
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
  checkpoint: Flag,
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
    step.title.includes("\n") ||
    step.kind === "command" ||
    step.kind === "files",
  );
  const totals = step.files?.reduce<readonly [number, number]>(
    ([added, removed], f) => [added + (f.additions ?? 0), removed + (f.deletions ?? 0)],
    [0, 0],
  );
  const side = step.kind === "tool" ? about(step.input) : null;
  const line = (
    <>
      <Icon className="size-3.5 shrink-0" aria-hidden />
      {step.from && <span className="shrink-0 text-xs font-medium">{visibleText(step.from)}</span>}
      <span
        className={cn(
          "min-w-0 truncate",
          step.kind === "command" || step.kind === "files" ? "font-mono text-xs" : "",
          step.kind !== "thinking" && step.kind !== "checkpoint" && "text-foreground",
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
  if (step.kind === "thinking")
    return (
      <Markdown
        text={step.output!}
        className="pb-2 pl-5.5 text-[13px]! leading-5! text-muted-foreground"
      />
    );
  if (step.files)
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
  warning: "text-warning",
};
function EntryView({
  entry,
  request,
}: {
  entry: Exclude<Entry, Step>;
  request: RequestView | undefined;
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
          <From name={entry.from} />
          <Markdown text={entry.text} />
        </div>
      );
    case "plan":
      return (
        <section aria-label="Plan" className="my-2.5 rounded-xl px-4 py-3 shadow-edge">
          <p className="mb-1.5 flex items-center gap-2 text-xs font-semibold text-muted-foreground">
            <ListTodo className="size-3.5" aria-hidden />
            Plan
          </p>
          <Markdown text={entry.text} className="text-[13px]!" />
        </section>
      );
    case "error":
      return (
        <div className="my-2.5 flex gap-2.5 rounded-xl px-4 py-3 tone [--tone:var(--destructive)]">
          <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <p className="min-w-0 break-words whitespace-pre-wrap">{entry.text}</p>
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
    case "request":
      return (
        <section
          aria-label={`Request: ${visibleText(entry.title)}`}
          className={cn(
            "my-2.5 rounded-xl px-4 py-3",
            request
              ? "bg-card shadow-[inset_0_0_0_1.5px_color-mix(in_srgb,var(--warning)_55%,transparent)]"
              : "shadow-edge",
          )}
        >
          <div className="flex items-start gap-2.5">
            {request ? (
              <CircleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
            ) : entry.answer ? (
              entry.answer.decision === "deny" ? (
                <X className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
              ) : (
                <Check className="mt-0.5 size-4 shrink-0 text-success" aria-hidden />
              )
            ) : (
              <Clock className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
            )}
            <div className="min-w-0 flex-1">
              <From name={entry.from} />
              <p className="font-medium break-words">{visibleText(entry.title)}</p>
              {request ? (
                <RequestAnswer request={request} className="mt-2.5" />
              ) : (
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {entry.answer
                    ? `${{ approve: "Approved", deny: "Denied" }[entry.answer.decision] ?? "Answered"} by ${entry.answer.by}${entry.answer.text ? `: ${entry.answer.text}` : ""}`
                    : "No longer open"}
                </p>
              )}
            </div>
          </div>
        </section>
      );
  }
}
