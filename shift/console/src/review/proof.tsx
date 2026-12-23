import type { JobDetail } from "@lictory/shift-contracts/api";
import type { DiffFile, JobDiff } from "@lictory/shift-contracts/work";
import {
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleMinus,
  FileWarning,
  ListTodo,
  MessageSquarePlus,
  MessageSquareCheck,
  Shield,
} from "lucide-react";
import type { ReactNode } from "react";
import { visibleText, webLink } from "../lib/format.ts";
import { useProjects } from "../lib/queries.ts";
import { useStore, type Store } from "../lib/store.ts";
import { plain } from "../lib/transcript.ts";
import { CopyButton, Time } from "../ui/bits.tsx";
import { IconButton } from "../ui/button.tsx";
import {
  ApproveButton,
  HostLink,
  MergeButton,
  methodLabel,
  MoreDecisions,
  short,
} from "./decide.tsx";
import { unusualFile } from "./diff.ts";
import type { Draft, Quote } from "./draft.ts";
import type { Local, Ran } from "./evidence.ts";
import type { Action } from "./standing.ts";

type Proof = NonNullable<JobDetail["change"]["evidence"]>[number];
const icons = {
  success: <CircleCheck className="text-success" aria-label="Passed" />,
  failure: <CircleAlert className="text-destructive" aria-label="Failed" />,
  pending: <CircleDashed className="text-muted-foreground" aria-label="Running" />,
  neutral: <CircleMinus className="text-muted-foreground" aria-label="No result" />,
};
const outcome = {
  passed: icons.success,
  failed: icons.failure,
  running: icons.pending,
  unclear: icons.neutral,
  denied: icons.neutral,
  not_run: icons.neutral,
};

/** Failures first: they decide. */
const weight = { failure: 0, pending: 1, neutral: 2, success: 3 };

const quoteOf = (e: Proof): Quote => ({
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
  quote,
  draft,
}: {
  icon: ReactNode;
  title: ReactNode;
  note?: ReactNode;
  url?: string | null;
  detail?: string | null;
  quote?: Quote;
  draft?: Store<Draft> | null;
}) {
  return (
    <li className="py-1.5">
      <div className="flex items-start gap-2 [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0">
        {icon}
        <div className="min-w-0 flex-1 wrap-anywhere">
          {url ? <HostLink href={url}>{title}</HostLink> : title}
          {note && <span className="block text-xs leading-4 text-muted-foreground">{note}</span>}
        </div>
        {quote && draft && <Pick quote={quote} draft={draft} />}
      </div>
      {detail && (
        <pre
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
const Part = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="border-b px-4 py-2.5 last:border-b-0">
    <h3 className="text-xs font-semibold text-muted-foreground">{title}</h3>
    {children}
  </section>
);
/** What passed is one line until someone asks. */
const Folded = ({ label, children }: { label: string; children: ReactNode }) => (
  <details className="group py-0.5">
    <summary className="flex min-h-7 list-none items-center gap-2 rounded-sm touch:min-h-10 [&>svg]:size-4 [&>svg]:shrink-0">
      <CircleCheck className="text-success" aria-hidden />
      <span className="flex-1">{label}</span>
      <span className="text-xs text-muted-foreground group-open:hidden">Show</span>
      <span className="hidden text-xs text-muted-foreground group-open:inline">Hide</span>
    </summary>
    <ul className="pl-6">{children}</ul>
  </details>
);
const FEW = 3;

/** What proves this commit, what does not, and the decision. Silence is never shown as a pass. */
export function ProofCard({
  job,
  diff,
  local,
  hosted,
  draft,
  shown,
  openFile,
}: {
  job: JobDetail;
  diff: JobDiff | undefined;
  /** Null while the log is not read as far as the last edit. */
  local: Local | null;
  hosted: boolean;
  /** Null: this person cannot send anything back. */
  draft: Store<Draft> | null;
  /** What the page already offers at its top. */
  shown: readonly (Action | null)[];
  openFile: (path: string) => void;
}) {
  const project = useProjects().byId(job.projectId);
  const { change } = job;
  local = change.local ?? local;
  const older = !!local?.headSha && local.headSha !== change.headSha;
  const all = (change.evidence ?? []).toSorted(
    (a, b) =>
      weight[a.conclusion] - weight[b.conclusion] || Number(b.required) - Number(a.required),
  );
  const checks = all.filter((e) => e.kind === "check");
  const reviews = all.filter((e) => e.kind !== "check");
  const passed = checks.filter((e) => e.conclusion === "success");
  const fold = passed.length > 1;
  // What discounts a review is said next to it.
  const warnings = change.warnings?.filter((w) => !reviews.some((e) => e.discounted === w)) ?? [];
  const checkItem = (e: Proof) => (
    <Item
      key={e.name}
      icon={icons[e.conclusion]}
      title={visibleText(e.name)}
      note={e.required ? null : "Optional"}
      url={webLink(e.url)}
      detail={e.conclusion === "failure" ? e.detail : null}
      {...(e.conclusion === "failure" && { quote: quoteOf(e), draft })}
    />
  );
  const ran = (r: Ran, stale = false) => (
    <Item
      key={r.command}
      icon={stale ? icons.neutral : outcome[r.result]}
      title={<span className="font-mono text-xs">{visibleText(r.command.split("\n")[0]!)}</span>}
      note={
        stale
          ? "Earlier or unverified work"
          : {
              passed: r.what,
              failed: `${r.what} failed`,
              running: "Running",
              denied: "Permission denied",
              not_run: "No recorded run",
              unclear: r.output ? "Read its output" : "Result unclear",
            }[r.result]
      }
      detail={
        !stale && ["failed", "unclear"].includes(r.result) ? (r.output?.slice(-1500) ?? null) : null
      }
      {...(!older &&
        !stale &&
        r.result === "failed" && {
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
  const files = diff?.files ?? [];
  const look = files.flatMap((file): [DiffFile, string][] => {
    const why = diff!.protected.includes(file.path) ? "Protected" : unusualFile(file);
    return why ? [[file, why]] : [];
  });
  const settled = ["merged", "closed"].includes(change.state);
  const waiting = change.state === "pushed" && hosted;

  return (
    <section aria-label="Evidence" className="rounded-xl bg-card shadow-edge">
      <div className="flex min-h-10 items-center gap-2 border-b px-4">
        <h2 className="flex-1 font-semibold">Evidence</h2>
        {change.headSha && (
          <span className="flex items-center font-mono text-xs text-muted-foreground">
            {short(change.headSha)}
            <CopyButton text={change.headSha} label="Copy commit" />
          </span>
        )}
      </div>
      {change.publishedHeadSha && change.publishedHeadSha !== change.headSha && (
        <p className="border-b px-4 py-2.5 text-warning">
          Someone else changed the branch after the agent&apos;s {short(change.publishedHeadSha)}.
        </p>
      )}
      <Part title="Checks">
        <ul>
          {(fold ? checks.filter((e) => e.conclusion !== "success") : checks).map(checkItem)}
          {change.missingChecks?.map((name) => (
            <Item
              key={name}
              icon={icons.pending}
              title={visibleText(name)}
              note="Not reported yet"
            />
          ))}
          {!checks.length && !change.missingChecks?.length && (
            <Item
              icon={icons.neutral}
              title="Not checked"
              note={
                !hosted
                  ? "No code host is connected."
                  : waiting
                    ? "The pull request is not open yet."
                    : "The code host reported no checks."
              }
            />
          )}
        </ul>
        {fold && <Folded label={`${passed.length} passed`}>{passed.map(checkItem)}</Folded>}
      </Part>
      <Part title={older ? "Earlier work · " + short(local!.headSha) : "Run by the agent"}>
        {!local ? (
          <p className="py-1.5 text-muted-foreground">Reading the log…</p>
        ) : (
          <ul>
            {local.after.map((r) => ran(r))}
            {!local.after.length && (
              <Item icon={icons.neutral} title="Nothing after the last edit" />
            )}
            {!local.after.length && local.before.slice(-FEW).map((r) => ran(r, true))}
          </ul>
        )}
      </Part>
      {(reviews.length > 0 || !settled) && (
        <Part title="Reviews">
          <ul>
            {reviews.map((e) => (
              <Item
                key={`${e.kind}:${e.name}:${e.userId}`}
                icon={icons[e.discounted ? "neutral" : e.conclusion]}
                title={
                  e.kind === "agent_review"
                    ? "Reviewing agent"
                    : `${visibleText(e.name)}${e.kind === "approval" ? " in Shift" : ""}`
                }
                note={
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
                }
                url={webLink(e.url)}
                detail={e.conclusion === "failure" ? e.detail : null}
                {...(e.conclusion === "failure" && { quote: quoteOf(e), draft })}
              />
            ))}
            {!reviews.length && <Item icon={icons.neutral} title="Not reviewed" />}
          </ul>
        </Part>
      )}
      {look.length > 0 && (
        <Part title="Look here first">
          <ul className="py-1">
            {look.slice(0, 12).map(([file, why]) => (
              <li key={file.path}>
                <button
                  type="button"
                  onClick={() => openFile(file.path)}
                  className="-mx-1.5 flex min-h-7 w-[calc(100%+0.75rem)] items-center gap-2 rounded-md px-1.5 text-left hover:bg-muted touch:min-h-10"
                >
                  {why === "Protected" ? (
                    <Shield className="size-4 shrink-0 text-warning" aria-hidden />
                  ) : (
                    <FileWarning className="size-4 shrink-0 text-warning" aria-hidden />
                  )}
                  <span
                    className="min-w-0 flex-1 truncate font-mono text-xs"
                    title={visibleText(file.path)}
                  >
                    {visibleText(file.path)}
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">{why}</span>
                </button>
              </li>
            ))}
          </ul>
        </Part>
      )}
      {local && local.openSteps.length > 0 && !settled && change.state !== "open" && (
        <Part title="Left open in the plan">
          <ul>
            {local.openSteps.map((step, i) => (
              <Item
                key={i}
                icon={<ListTodo className="text-muted-foreground" aria-hidden />}
                title={visibleText(step)}
              />
            ))}
          </ul>
        </Part>
      )}
      {change.state === "open" && (
        <Part title="Merge">
          {warnings.map((w) => (
            <p key={w} className="pt-1.5">
              {visibleText(w)}
            </p>
          ))}
          <p className="pt-1.5 text-xs leading-4 wrap-anywhere text-muted-foreground">
            {visibleText(change.branch ?? "")} → {visibleText(job.baseBranch)}
            {project &&
              ` · ${project.repository.fullName} · ${methodLabel[project.policy.mergeMethod]}`}
            {webLink(change.url) && change.number && (
              <>
                {" · "}
                <HostLink href={webLink(change.url)!}>#{change.number}</HostLink>
              </>
            )}
          </p>
          <div className="flex flex-wrap items-center gap-2 pt-2 pb-1 empty:hidden">
            {!shown.includes("merge") && <MergeButton job={job} />}
            {!shown.includes("approve") && <ApproveButton job={job} />}
            <MoreDecisions job={job} />
          </div>
        </Part>
      )}
    </section>
  );
}
