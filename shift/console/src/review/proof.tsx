import type { JobDetail } from "@lictory/shift-contracts/api";
import type { JobDiff } from "@lictory/shift-contracts/work";
import {
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleMinus,
  FileWarning,
  MessageSquarePlus,
  MessageSquareCheck,
  Shield,
} from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { useId, useState, type ReactNode } from "react";
import { cn } from "../lib/cn.ts";
import { api, read } from "../lib/api.ts";
import { visibleText, webLink } from "../lib/format.ts";
import { queries, refreshJob } from "../lib/queries.ts";
import { useStore, type Store } from "../lib/store.ts";
import { plain } from "../lib/transcript.ts";
import { Time } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { act } from "../ui/toast.tsx";
import { ApproveButton, Facts, HostLink, MergeButton, MoreDecisions } from "./decide.tsx";
import { unusualFile } from "./diff.ts";
import type { Draft, Quote } from "./draft.ts";
import type { AgentRun } from "@lictory/shift-contracts/evidence";
import { checkedBy, isUnchecked, openOf, ranBadly, type Action } from "./standing.ts";

type Evidence = NonNullable<JobDetail["change"]["evidence"]>[number];
const icons = {
  success: <CircleCheck className="text-success" aria-label="Passed" />,
  failure: <CircleAlert className="text-destructive" aria-label="Failed" />,
  pending: <CircleDashed className="text-muted-foreground" aria-label="Running" />,
  neutral: <CircleMinus className="text-muted-foreground" aria-label="No result" />,
};
const outcome = {
  passed: icons.success,
  failed: icons.failure,
  unclear: icons.neutral,
  denied: icons.neutral,
  not_run: icons.neutral,
};

/** What went wrong is said last. */
const toEnd = (element: HTMLElement | null) => {
  if (element) element.scrollTop = element.scrollHeight;
};

/** Failures first: they decide. */
const weight = { failure: 0, pending: 1, neutral: 2, success: 3 };

const quoteOf = (e: Evidence): Quote => ({
  id: `${e.kind}:${e.name}`,
  title:
    e.kind === "check"
      ? `Check ${e.conclusion === "failure" ? "failed" : "result"}: ${e.name}`
      : `${e.kind === "agent_review" ? "Agent review" : `Review by ${e.name}`}`,
  url: webLink(e.url),
  detail: e.detail && plain(e.detail),
});
/** Every red check and objection, for one message to the agent. */
export const objections = (job: JobDetail) =>
  (job.change.evidence ?? []).filter((e) => e.conclusion === "failure").map(quoteOf);

function Item({
  icon,
  title,
  note,
  url,
  detail,
  folded,
  quote,
  draft,
}: {
  icon: ReactNode;
  title: ReactNode;
  note?: ReactNode;
  url?: string | null;
  detail?: string | null;
  /** The excerpt opens from the title. */
  folded?: boolean;
  quote?: Quote;
  draft?: Store<Draft> | null;
}) {
  const [open, setOpen] = useState(!folded);
  const excerpt = useId();
  return (
    <li className="py-1.5">
      <div className="flex items-start gap-2 [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0">
        {icon}
        <div className="min-w-0 flex-1 wrap-anywhere">
          {url ? <HostLink href={url}>{title}</HostLink> : title}
          {folded && detail && (
            <button
              type="button"
              aria-expanded={open}
              aria-controls={excerpt}
              onClick={() => setOpen(!open)}
              className="ml-2 text-xs text-muted-foreground underline decoration-input underline-offset-3 hover:text-foreground touch:-my-2 touch:py-2"
            >
              Output
            </button>
          )}
          {note && <span className="block text-xs leading-4 text-muted-foreground">{note}</span>}
        </div>
        {quote && draft && <Pick quote={quote} draft={draft} />}
      </div>
      {detail && open && (
        <pre
          id={excerpt}
          ref={toEnd}
          tabIndex={0}
          aria-label="Excerpt"
          className="mt-1.5 max-h-44 overflow-auto rounded-md bg-code px-2.5 py-1.5 font-mono text-xs leading-5 whitespace-pre-wrap wrap-anywhere shadow-edge"
        >
          {visibleText(plain(detail))}
        </pre>
      )}
    </li>
  );
}
function Pick({ quote, draft }: { quote: Quote; draft: Store<Draft> }) {
  const chosen = useStore(draft).quotes.some((q) => q.id === quote.id);
  return (
    <IconButton
      label={`${chosen ? "In your message" : "Add to your message"}: ${quote.title}`}
      aria-pressed={chosen}
      className="-my-1 aria-pressed:text-foreground"
      onClick={() =>
        draft.set((d) => ({
          ...d,
          quotes: chosen ? d.quotes.filter((q) => q.id !== quote.id) : [...d.quotes, quote],
        }))
      }
    >
      {chosen ? <MessageSquareCheck aria-hidden /> : <MessageSquarePlus aria-hidden />}
    </IconButton>
  );
}
/** What passed is one line until someone asks. */
const Folded = ({ label, children }: { label: string; children: ReactNode }) => (
  <li>
    <details className="group">
      <summary className="flex min-h-8 list-none items-center gap-2 rounded-sm touch:min-h-10 [&>svg]:size-4 [&>svg]:shrink-0">
        <CircleCheck className="text-success" aria-hidden />
        {label}
        <span className="text-xs text-muted-foreground underline decoration-input underline-offset-3 group-open:hidden">
          Show
        </span>
        <span className="hidden text-xs text-muted-foreground underline decoration-input underline-offset-3 group-open:inline">
          Hide
        </span>
      </summary>
      <ul className="pl-6">{children}</ul>
    </details>
  </li>
);
const Side = ({ title, children }: { title: string; children: ReactNode }) => (
  <section aria-label={title} className="min-w-0 px-4 py-3 md:px-5">
    <h2 className="mb-0.5 text-xs font-semibold text-muted-foreground">{title}</h2>
    <ul>{children}</ul>
  </section>
);
const FEW = 5;

/** What speaks for this commit, what is open, and the decision. Silence is never shown as a pass. */
export function Proof({
  job,
  diff,
  draft,
  shown,
  text,
  openFile,
  children,
}: {
  job: JobDetail;
  diff: JobDiff | undefined;
  /** Null: this person cannot send anything back. */
  draft: Store<Draft> | null;
  shown: readonly (Action | null)[];
  /** What became of it, once there is nothing left to weigh. */
  text: string;
  openFile: (path: string) => void;
  /** What can be done next. */
  children: ReactNode;
}) {
  const { change } = job;
  const settled = change.state === "merged" || change.state === "closed";
  const all = change.evidence ?? [];
  const checks = all.filter((e) => e.kind === "check");
  const reviews = all.filter((e) => e.kind !== "check");
  const passed = checks.filter((e) => e.conclusion === "success");
  const good = (e: Evidence) => e.conclusion === "success" && !e.discounted;
  // With nothing to weigh, one line says so: who looks here came for the answer and the diff.
  const alone = isUnchecked(job);
  const ran = (!alone || ranBadly(job) ? change.agentRuns : null) ?? [];
  const others = [...checks, ...reviews]
    .filter((e) => !good(e))
    .toSorted((a, b) => weight[a.conclusion] - weight[b.conclusion]);
  // What a row below says with its excerpt is not said twice.
  const open =
    settled || alone
      ? []
      : openOf(job).filter(
          (one) => !others.some((e) => e.discounted === one || one.includes(e.name)),
        );
  const look = ((!settled && diff?.files) || []).flatMap((file) => {
    const why = diff!.protected.includes(file.path) ? "Protected" : unusualFile(file);
    return why ? [[file, why] as const] : [];
  });
  const item = (e: Evidence) => (
    <Item
      key={`${e.kind}:${e.name}:${e.userId}`}
      icon={icons[e.discounted ? "neutral" : e.conclusion]}
      title={
        e.kind === "agent_review"
          ? "Reviewing agent"
          : visibleText(e.name) + (e.kind === "approval" ? " in Shift" : "")
      }
      note={
        e.kind === "check" ? (
          e.required ? null : (
            "Optional"
          )
        ) : (
          <>
            {e.discounted ??
              {
                success: "Approved",
                failure: "Asks for changes",
                pending: "On an earlier commit",
                neutral: "Commented",
              }[e.conclusion]}{" "}
            · <Time at={e.at} />
          </>
        )
      }
      url={webLink(e.url)}
      detail={e.conclusion === "failure" ? e.detail : null}
      {...(e.conclusion === "failure" && { quote: quoteOf(e), draft })}
    />
  );
  const command = (r: AgentRun) => (
    <Item
      key={r.command}
      icon={r.result === "passed" && r.beforeLastEdit ? icons.neutral : outcome[r.result]}
      title={<span className="font-mono text-xs">{visibleText(r.command.split("\n")[0]!)}</span>}
      note={
        {
          passed: r.beforeLastEdit ? "Passed before the last edit" : null,
          failed: r.beforeLastEdit ? "Before the last edit" : null,
          denied: "Not allowed",
          not_run: "Not run",
          unclear: "Result unclear",
        }[r.result]
      }
      detail={r.output?.slice(-1500) || null}
      folded={!["failed", "unclear"].includes(r.result)}
      {...(r.result === "failed" && {
        quote: {
          id: `ran:${r.command}`,
          title: `Failed: ${r.command}`,
          url: null,
          detail: r.output?.slice(-1500) ?? null,
        },
        draft,
      })}
    />
  );
  const proven = [
    ...(passed.length > 1
      ? [
          <Folded key="checks" label={`${passed.length} checks passed`}>
            {passed.map(item)}
          </Folded>,
        ]
      : passed.map(item)),
    ...reviews.filter(good).map(item),
  ];
  const missing = [
    ...others.map(item),
    ...open.map((one) => (
      <Item
        key={one}
        icon={<CircleDashed className="text-warning" aria-hidden />}
        title={visibleText(one)}
      />
    )),
    ...look.slice(0, FEW).map(([file, why]) => (
      <li key={file.path}>
        <button
          type="button"
          onClick={() => openFile(file.path)}
          className="-mx-1.5 flex min-h-8 w-[calc(100%+0.75rem)] items-center gap-2 rounded-md px-1.5 text-left hover:bg-muted touch:min-h-10 [&>svg]:size-4 [&>svg]:shrink-0"
        >
          {why === "Protected" ? (
            <Shield className="text-warning" aria-hidden />
          ) : (
            <FileWarning className="text-warning" aria-hidden />
          )}
          <span className="min-w-0 truncate font-mono text-xs" title={visibleText(file.path)}>
            {visibleText(file.path)}
          </span>
          <span className="shrink-0 text-xs text-muted-foreground">{why}</span>
        </button>
      </li>
    )),
    look.length > FEW && (
      <li key="more" className="py-1 pl-6 text-xs text-muted-foreground">
        {look.length - FEW} more files marked below
      </li>
    ),
  ].filter(Boolean);
  const weighed =
    change.state !== "none" && !alone && (!settled || proven.length + missing.length > 0);
  const decides = shown.includes("merge") || shown.includes("approve");
  return (
    <section
      aria-label="Evidence and decision"
      className="overflow-hidden border-b bg-card max-md:border-t md:rounded-xl md:border-0 md:shadow-edge"
    >
      {weighed && (
        <div className="grid divide-border max-md:divide-y md:grid-cols-2 md:divide-x">
          <Side title="For">
            {proven.length ? (
              proven
            ) : (
              <li className="py-1.5 text-muted-foreground">Nothing yet.</li>
            )}
          </Side>
          <Side title="Open">
            {missing.length ? missing : <li className="py-1.5 text-muted-foreground">Nothing.</li>}
          </Side>
        </div>
      )}
      {alone && missing.length > 0 && <Side title="Look at">{missing}</Side>}
      {ran.length > 0 && (
        <div className={cn((weighed || missing.length > 0) && "border-t")}>
          <Side title="Run by the agent">{ran.map(command)}</Side>
        </div>
      )}
      <div
        className={cn(
          "flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5 md:px-5",
          (weighed || missing.length > 0 || ran.length > 0) && "border-t",
          decides && "lamplit",
        )}
      >
        <div className="min-w-0 flex-[1_1_16rem]">
          {(alone || change.state !== "open") && (
            <p className="wrap-anywhere">
              {visibleText(alone ? checkedBy(job) + "." : text)}
              {change.state === "merged" && job.source.kind === "pipeline" && <Mended job={job} />}
            </p>
          )}
          {change.headSha && <Facts job={job} />}
        </div>
        <div className="flex flex-wrap items-center gap-2 empty:hidden">
          <MoreDecisions job={job} />
          {!shown.includes("approve") && <ApproveButton job={job} />}
          {!shown.includes("merge") && <MergeButton job={job} />}
          {children}
          {job.settled !== null && (
            <Button
              variant="ghost"
              onClick={() =>
                act(async () => {
                  await read(
                    api.attention[":id"].$post({
                      param: { id: job.id },
                      json: { generation: job.generation, dismiss: !job.settled },
                    }),
                  );
                  await refreshJob(job.id);
                })
              }
            >
              {job.settled ? "Put back on Work" : "Done with this"}
            </Button>
          )}
        </div>
      </div>
    </section>
  );
}
/** What a repair was for. */
function Mended({ job }: { job: JobDetail }) {
  const { data } = useQuery(queries.project(job.projectId));
  const mended = data?.runs.length && data.runs.every((r) => r.state === "passed");
  return mended ? <> {visibleText(job.baseBranch)} passes again.</> : null;
}
