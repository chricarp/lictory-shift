import type { AttentionItem, RequestView } from "@lictory/shift-contracts/api";
import { requestedAction } from "@lictory/shift-contracts/requests";
import { Link } from "@tanstack/react-router";
import { ChevronDown } from "lucide-react";
import {
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { api, read } from "../lib/api.ts";
import { cn } from "../lib/cn.ts";
import { plural, visibleText } from "../lib/format.ts";
import { causeLabel } from "../lib/labels.ts";
import { refreshJob } from "../lib/queries.ts";
import { letters } from "../shell/shortcuts.ts";
import { Time } from "../ui/bits.tsx";
import { Button, buttonClass, type ButtonProps } from "../ui/button.tsx";
import { act } from "../ui/toast.tsx";
import { details, isLong, Moved, once, RequestAnswer, useAnswer } from "./request-card.tsx";

// What waits for a person: a row each, the answer in the row. After an answer the next one has the
// focus, so a queue is worked off without the mouse.

/** After an answer the next row stands where the last one was. A key pressed twice must not reach it. */
const REST = 700;
let answered = -Infinity;

const row = (id: string) => document.querySelector<HTMLElement>(`[data-decision="${id}"]`);
/** Where the focus goes when this row is gone. Call it before it goes. */
function after(id: string) {
  const all = [...document.querySelectorAll<HTMLElement>("[data-decision]")];
  const at = all.findIndex((r) => r.dataset.decision === id);
  const next = (all[at + 1] ?? all[at - 1])?.dataset.decision;
  return () => {
    answered = performance.now();
    setTimeout(() => {
      const link = next && row(next)?.querySelector<HTMLElement>("[data-row]");
      (link || document.querySelector<HTMLElement>("#main h1"))?.focus();
    }, 60);
  };
}
/** 1, 2, 3 press the buttons of the row that has the focus. */
export function decisionKeys(event: KeyboardEvent) {
  if (!/^[1-9]$/.test(event.key) || event.repeat || event.ctrlKey || event.metaKey || event.altKey)
    return;
  const target = event.target as HTMLElement;
  if (!letters.get() || target.matches("input, textarea, select")) return;
  const buttons = target
    .closest("[data-decision]")
    ?.querySelectorAll<HTMLElement>("[data-act]:not(:disabled)");
  const button = buttons?.[Number(event.key) - 1];
  if (!button) return;
  event.preventDefault();
  if (performance.now() - answered > REST) button.click();
}

/** A button of a row, with the number that presses it once the row has the focus. */
const Act = ({ n, children, ...props }: ButtonProps & { n: number }) => (
  <Button size="sm" data-act {...props}>
    <Digit n={n} />
    {children}
  </Button>
);
const Digit = ({ n }: { n: number }) => (
  <span
    aria-hidden
    className="hidden font-mono text-[11px] opacity-70 group-focus-within/row:inline touch:hidden!"
  >
    {n}
  </span>
);

function Row({
  item,
  what,
  code = false,
  about,
  tone,
  children,
  below,
  box,
  onPointerDownCapture,
}: {
  item: AttentionItem;
  what: string;
  code?: boolean;
  about?: ReactNode;
  tone?: "danger";
  children: ReactNode;
  below?: ReactNode;
  box?: React.Ref<HTMLLIElement>;
  onPointerDownCapture?: () => void;
}) {
  const { job } = item;
  return (
    <li
      ref={box}
      data-decision={job.id}
      onPointerDownCapture={onPointerDownCapture}
      className="group/row lamplit border-b px-4 py-2.5 last:border-b-0 md:px-5"
    >
      <div className="grid grid-cols-[0.5rem_minmax(0,1fr)_auto] items-center gap-x-3.5 gap-y-2.5 lg:grid-cols-[0.5rem_minmax(0,1fr)_auto_2.5rem]">
        <span
          className={cn(
            "lamp self-start mt-1.5",
            tone === "danger" && "[--brand:var(--destructive)]",
          )}
          aria-hidden
        />
        <Link
          data-row
          to="/jobs/$jobId"
          params={{ jobId: job.id }}
          className="block min-w-0 rounded-sm outline-offset-4"
        >
          <span
            className={cn(
              "block font-medium wrap-anywhere whitespace-pre-line",
              code && "font-mono text-[12.5px]",
              isLong(what) && "line-clamp-3",
            )}
          >
            {visibleText(what)}
          </span>
          <span className="mt-0.5 line-clamp-2 text-xs leading-4.5 text-muted-foreground">
            <span className="mr-1.5 font-mono">{job.name}</span>
            {about}
          </span>
        </Link>
        <div className="flex flex-wrap items-center gap-2 max-lg:order-1 max-lg:col-span-2 max-lg:col-start-2">
          {children}
        </div>
        <Time at={item.since} className="self-start text-right text-xs leading-5" />
      </div>
      {below && <div className="mt-3 ml-5.5 max-w-3xl">{below}</div>}
    </li>
  );
}

/** What stands beside each option comes as a list. */
const inOneLine = (text: string) => text.replace(/^\s*- /gm, "").replace(/\s*\n+\s*/g, " · ");
const SHORT_LABEL = 24;
function Request({ item, request }: { item: AttentionItem; request: RequestView }) {
  const { send, busy, missed, steady } = useAnswer<HTMLLIElement>(request);
  const { reason, code } = details(request);
  const [open, setOpen] = useState(false);
  const body = useId();
  const permission = request.kind === "permission";
  const allow = once(request.options);
  const long = isLong(code ?? "") || (reason?.length ?? 0) > 300;
  const plain =
    request.options.length > 0 &&
    request.options.length <= 3 &&
    request.options.every((o) => o.label.length <= SHORT_LABEL);
  const decide = async (
    event: MouseEvent,
    decision: "approve" | "deny" | "answer",
    option: string | null = null,
  ) => {
    const go = after(item.job.id);
    if (await send(event, decision, option)) go();
  };
  const expand = (n: number, label: string) => (
    <Act
      n={n}
      aria-expanded={open}
      aria-controls={open ? body : undefined}
      onClick={() => setOpen(!open)}
    >
      {label}
      <ChevronDown className={cn("transition-transform", open && "rotate-180")} aria-hidden />
    </Act>
  );
  return (
    <Row
      item={item}
      box={steady.box}
      onPointerDownCapture={steady.onPointerDownCapture}
      what={permission && code ? code : request.title}
      code={permission && requestedAction(request.action) !== null}
      about={
        <>
          {visibleText(item.job.title)}
          {reason && ` · ${visibleText(inOneLine(reason))}`}
        </>
      }
      below={
        open && (
          <div id={body}>
            <RequestAnswer request={request} onAnswered={after(item.job.id)} />
          </div>
        )
      }
    >
      {missed && <Moved />}
      {permission && !long && allow !== undefined ? (
        <>
          <Act
            n={1}
            variant="primary"
            disabled={busy}
            aria-label={`Allow once: ${visibleText(code ?? request.title)}`}
            onClick={(e) => decide(e, "approve", allow)}
          >
            Allow once
          </Act>
          <Act
            n={2}
            disabled={busy}
            aria-label={`Deny: ${visibleText(code ?? request.title)}`}
            onClick={(e) => decide(e, "deny")}
          >
            Deny
          </Act>
        </>
      ) : !permission && plain && !open ? (
        <>
          {request.options.map((o, i) => (
            <Act
              key={o.id}
              n={i + 1}
              disabled={busy}
              className="font-semibold"
              onClick={(e) => decide(e, "answer", o.id)}
            >
              {visibleText(o.label)}
            </Act>
          ))}
          {expand(request.options.length + 1, "Other")}
        </>
      ) : (
        expand(1, open ? "Close" : permission ? "Read all" : "Answer")
      )}
    </Row>
  );
}

const forJob = (item: AttentionItem) => ({ param: { id: item.job.id } });
function useDismissal(
  items: readonly AttentionItem[],
  onDismissed: (all: AttentionItem[]) => void,
) {
  const each = async (run: (item: AttentionItem) => Promise<unknown>, done: string) => {
    const go = after(items[0]!.job.id);
    const worked = await act(async () => {
      for (const item of items) await run(item);
    }, done);
    await Promise.all(items.map((i) => refreshJob(i.job.id)));
    if (worked) go();
    return worked;
  };
  const names = items.length > 1 ? plural(items.length, "job") : items[0]!.job.name;
  return {
    retry: () =>
      each(
        (i) => read(api.jobs[":id"].retry.$post({ ...forJob(i), json: {} })),
        `${names} queued again`,
      ),
    dismiss: async () => {
      const worked = await each((i) => dismissal(i, true), `${names} dismissed`);
      if (worked) onDismissed([...items]);
    },
  };
}
export const dismissal = (item: AttentionItem, dismiss: boolean) =>
  read(
    api.attention[":id"].$post({
      ...forJob(item),
      json: { generation: item.job.generation, dismiss },
    }),
  );

function Failure({
  items,
  onDismissed,
}: {
  items: readonly AttentionItem[];
  onDismissed: (all: AttentionItem[]) => void;
}) {
  const [first] = items;
  const { retry, dismiss } = useDismissal(items, onDismissed);
  const many = items.length > 1;
  return (
    <Row
      item={first!}
      tone="danger"
      what={many ? `${items.length} jobs failed: ${causeLabel(first!.cause)}` : first!.job.title}
      about={
        many
          ? items
              .slice(1, 8)
              .map((i) => i.job.name)
              .join(" ") + (items.length > 8 ? ` and ${items.length - 8} more` : "")
          : visibleText(first!.reason ?? "Failed")
      }
    >
      <Act n={1} onClick={retry}>
        {many ? "Try all again" : "Try again"}
      </Act>
      <Act n={2} variant="ghost" onClick={dismiss}>
        Dismiss
      </Act>
    </Row>
  );
}

const reviewLabel: Partial<Record<AttentionItem["action"], string>> = {
  send_back: "Send back",
  message: "Reply",
  review: "Review",
  take: "Review",
};
function Job({
  item,
  onDismissed,
}: {
  item: AttentionItem;
  onDismissed: (all: AttentionItem[]) => void;
}) {
  const { job } = item;
  const { dismiss } = useDismissal([item], onDismissed);
  const take = item.action === "take";
  const ready = item.kind === "change_ready";
  const link = (
    <Link
      data-act
      to="/jobs/$jobId"
      params={{ jobId: job.id }}
      search={item.action === "message" ? {} : { view: job.group && ready ? "compare" : "review" }}
      className={buttonClass(ready ? "primary" : "secondary", "sm")}
    >
      <Digit n={1} />
      {job.group && ready ? "Compare" : (reviewLabel[item.action] ?? "Open")}
      <span className="sr-only"> {job.name}</span>
    </Link>
  );
  return (
    <Row
      item={item}
      what={job.title}
      {...(item.cause === "checks" && { tone: "danger" as const })}
      about={visibleText(item.reason ?? (take ? "Ready to take" : ready ? "Ready to merge" : ""))}
    >
      {item.action === "publish" ? (
        <Act
          n={1}
          onClick={() =>
            act(async () => {
              await read(
                api.jobs[":id"].steps.$post({ ...forJob(item), json: { step: "publish" } }),
              );
              await refreshJob(job.id);
            }, "Publishing again")
          }
        >
          Publish again
        </Act>
      ) : (
        link
      )}
      {take && (
        <Act n={2} variant="ghost" onClick={dismiss}>
          Dismiss
        </Act>
      )}
    </Row>
  );
}

/** Three or more that failed for the same reason are one thing to decide. */
const TOGETHER = 3;
export function Decisions({ items }: { items: readonly AttentionItem[] }) {
  const [gone, setGone] = useState<AttentionItem[]>([]);
  const list = useRef<HTMLUListElement>(null);
  const causes = Map.groupBy(
    items.filter((i) => i.kind === "failed"),
    (i) => i.cause,
  );
  const together = [...causes.values()].filter((all) => all.length >= TOGETHER);
  const inGroup = new Set(together.flat().map((i) => i.job.id));
  return (
    <>
      <ul ref={list} onKeyDown={decisionKeys}>
        {together.map((all) => (
          <Failure key={all[0]!.cause} items={all} onDismissed={setGone} />
        ))}
        {items.map((item) =>
          inGroup.has(item.job.id) ? null : item.request ? (
            <Request key={item.job.id} item={item} request={item.request} />
          ) : item.kind === "failed" ? (
            <Failure key={item.job.id} items={[item]} onDismissed={setGone} />
          ) : (
            <Job key={item.job.id} item={item} onDismissed={setGone} />
          ),
        )}
      </ul>
      {gone.length > 0 && (
        <p className="flex items-center gap-2 border-b px-4 py-1.5 text-muted-foreground md:px-5">
          {gone.length > 1 ? plural(gone.length, "job") : gone[0]!.job.name} dismissed
          <Button
            size="sm"
            variant="ghost"
            onClick={async () => {
              if (await act(() => Promise.all(gone.map((i) => dismissal(i, false))))) setGone([]);
              await Promise.all(gone.map((i) => refreshJob(i.job.id)));
            }}
          >
            Undo
          </Button>
        </p>
      )}
    </>
  );
}
