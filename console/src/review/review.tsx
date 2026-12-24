import type { JobDetail } from "@lictory/shift-contracts/api";
import type { DiffFile, JobDiff } from "@lictory/shift-contracts/work";
import { useQuery } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ChevronRight, Files, Columns2, Rows2, Pilcrow } from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { JobFiles } from "../job/files.tsx";
import { Markdown } from "../job/markdown.tsx";
import { cn } from "../lib/cn.ts";
import { plural, visibleText } from "../lib/format.ts";
import { useShortcuts } from "../lib/keys.ts";
import { queries } from "../lib/queries.ts";
import { recall, remember } from "../lib/recall.ts";
import { storage, useStore, type Store } from "../lib/store.ts";
import { on } from "../shell/shortcuts.ts";
import { Chip } from "../ui/bits.tsx";
import { Button, IconButton } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { Failed, RowsLoading } from "../ui/states.tsx";
import { CommentEditor, CommentNote, SentNote } from "./comment.tsx";
import { ApproveButton, MergeButton, short } from "./decide.tsx";
import {
  fileTree,
  ignoreSpace,
  afterViewed,
  inOrder,
  isGenerated,
  markWords,
  parsePatch,
  printOf,
  startsClosed,
  unusualFile,
  type Hunk,
} from "./diff.ts";
import {
  inPlace,
  linesOf,
  settle,
  whereNow,
  type Comment,
  type Draft,
  type Sent,
} from "./draft.ts";
import { FileDiff, type LineAt } from "./file-diff.tsx";
import { FileTree, Lines, statusLetter } from "./files.tsx";
import { Proof } from "./proof.tsx";
import type { Action } from "./standing.ts";
import { TakeAlong } from "./take-along.tsx";

const parsed = new WeakMap<DiffFile, Partial<Record<"all" | "words", Hunk[]>>>();
function hunksOf(file: DiffFile, ignoring: boolean): Hunk[] {
  if (!parsed.has(file)) parsed.set(file, {});
  const known = parsed.get(file)!;
  return (known[ignoring ? "words" : "all"] ??= markWords(
    ignoring ? ignoreSpace(parsePatch(file.patch ?? "")) : parsePatch(file.patch ?? ""),
  ));
}
const prints = new WeakMap<DiffFile, string>();
const print = (file: DiffFile) => {
  if (!prints.has(file)) prints.set(file, printOf(file));
  return prints.get(file)!;
};

const wide = globalThis.matchMedia?.("(min-width: 1024px)");
function useWide() {
  const [is, set] = useState(wide?.matches ?? true);
  useEffect(() => {
    const change = () => set(wide.matches);
    wide.addEventListener("change", change);
    return () => wide.removeEventListener("change", change);
  }, []);
  return is;
}

type Look = { head: string; prints: string[] };
/** The change as this person last saw it, when it was another one. */
function useSince(key: string, id: string, diff: JobDiff | undefined, active: boolean) {
  const [since, setSince] = useState<Look | null>(null);
  useEffect(() => {
    if (!active || !diff?.head || diff.live) return;
    const known = recall<Look & { before?: Look }>(key, id);
    // It stays until the next version, so that leaving the page does not lose it.
    const before = known && (known.head === diff.head ? known.before : known);
    const { head, prints } = before ?? { head: null, prints: [] };
    remember(key, id, {
      head: diff.head,
      prints: diff.files.map(print),
      ...(head && { before: { head, prints } }),
    });
    setSince(head ? { head, prints } : null);
  }, [key, id, diff, active]);
  return since;
}

const BAR = 44;
const HEAD = 40;
const GAP = 12;
const none: readonly never[] = [];

/** Everything a person needs to decide on a change, in the order they need it. */
export function Review({
  job,
  person,
  draft,
  sent,
  shown,
  text,
  active,
  children,
}: {
  job: JobDetail;
  person: string;
  /** Null: this person cannot send anything back. */
  draft: Store<Draft> | null;
  /** The comments the agent already got. */
  sent: readonly Sent[];
  shown: readonly (Action | null)[];
  text: string;
  /** On screen, so letters mean something here. */
  active: boolean;
  /** What can be done next. */
  children: ReactNode;
}) {
  const { data: diff, error, refetch } = useQuery(queries.diff(job.id));

  const all = useMemo(() => inOrder(fileTree(diff?.files ?? [])), [diff]);
  const since = useSince(`looked.${person}`, job.id, diff, active);
  const news = useMemo(
    () => (since ? all.filter((f) => !since.prints.includes(print(f))) : []),
    [all, since],
  );
  // On a pull request of people the rest is theirs.
  const agents = useMemo(() => all.filter((f) => f.byAgent), [all]);
  const mixed = agents.length > 0 && agents.length < all.length;
  const updated = since !== null && news.length > 0 && news.length < all.length;
  const [only, setOnly] = useState<"news" | "agents" | null>(null);
  const some = only === "news" ? news : only === "agents" ? agents : all;
  const files = some.length ? some : all;
  const isWide = useWide();
  const [ignoring, setIgnoring] = useState(() => storage.read("diff.space", false));
  const [splitting, setSplitting] = useState(() => storage.read("diff.split", false));
  const split = splitting && isWide;
  const [listed, setListed] = useState(false);

  const key = `viewed.${person}`;
  const [viewed, setViewed] = useState<ReadonlySet<string>>(
    () => new Set(recall<string[]>(key, job.id)),
  );
  const isViewed = useCallback((file: DiffFile) => viewed.has(print(file)), [viewed]);
  // What someone opened or closed by hand, by path.
  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map());
  const isOpen = (file: DiffFile) =>
    toggled.get(file.path) ?? !(startsClosed(file) || isViewed(file));
  const toggle = useCallback(
    (path: string, open: boolean) => setToggled((all) => new Map(all).set(path, open)),
    [],
  );
  const mark = useCallback(
    (file: DiffFile, seen: boolean) => {
      const next = new Set(viewed);
      if (seen) next.add(print(file));
      else next.delete(print(file));
      setViewed(next);
      toggle(file.path, !seen);
      const now = new Set(all.map(print));
      remember(
        key,
        job.id,
        [...next].filter((p) => now.has(p)),
      );
    },
    [viewed, all, key, job.id, toggle],
  );

  const scroller = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const above = useRef<HTMLDivElement>(null);
  const proof = useRef<HTMLDivElement>(null);
  const [margin, setMargin] = useState(0);
  const listing = files.length > 0;
  useLayoutEffect(() => {
    const box = scroller.current;
    if (!box) return;
    const measure = () => {
      if (list.current)
        setMargin(
          Math.round(
            list.current.getBoundingClientRect().top -
              box.getBoundingClientRect().top +
              box.scrollTop,
          ),
        );
    };
    measure();
    const watch = new ResizeObserver(measure);
    for (const el of [box, proof.current, above.current]) if (el) watch.observe(el);
    return () => watch.disconnect();
  }, [listing, split]);
  const virtual = useVirtualizer({
    count: files.length,
    getScrollElement: () => scroller.current,
    getItemKey: (i) => files[i]!.path,
    estimateSize: (i) => {
      const file = files[i]!;
      const rows = isOpen(file)
        ? hunksOf(file, ignoring).reduce((sum, h) => sum + h.lines.length + 1, 0)
        : 0;
      return HEAD + rows * 20 + GAP;
    },
    overscan: 2,
    scrollMargin: margin,
    scrollPaddingStart: BAR,
  });
  const items = virtual.getVirtualItems();
  const offset = (virtual.scrollOffset ?? 0) + BAR + HEAD;
  const at = offset < margin ? -1 : (items.find((i) => i.end > offset)?.index ?? -1);

  const go = useCallback(
    (index: number) => {
      const file = files[index];
      if (!file) return;
      virtual.scrollToIndex(index, { align: "start" });
      // The file may not be in the page before the list has scrolled to it.
      let tries = 20;
      const focus = () => {
        const head = scroller.current?.querySelector<HTMLElement>(
          `[data-file="${CSS.escape(file.path)}"] [data-head]`,
        );
        if (head) head.focus({ preventScroll: true });
        else if (tries--) requestAnimationFrame(focus);
      };
      requestAnimationFrame(focus);
    },
    [files, virtual],
  );
  const openFile = useCallback(
    (path: string) => {
      setListed(false);
      toggle(path, true);
      go(files.findIndex((f) => f.path === path));
    },
    [files, go, toggle],
  );
  const hunk = (step: 1 | -1) => {
    const box = scroller.current;
    if (!box) return;
    const edge = box.getBoundingClientRect().top + BAR + HEAD;
    const all = [...box.querySelectorAll<HTMLElement>("tr[data-hunk]")]
      .map((row) => [row, row.getBoundingClientRect().top - edge] as const)
      .toSorted((a, b) => a[1] - b[1]);
    const next = step === 1 ? all.find(([, y]) => y > 4) : all.findLast(([, y]) => y < -4);
    if (!next) return go(step === 1 ? at + 1 : Math.max(0, at - 1));
    box.scrollBy({ top: next[1] });
    next[0].nextElementSibling
      ?.querySelector<HTMLElement>("[data-line]")
      ?.focus({ preventScroll: true });
  };
  useShortcuts(
    active && files.length
      ? {
          j: on(() => go(Math.min(files.length - 1, at + 1))),
          k: on(() => go(Math.max(0, at - 1))),
          n: on(() => hunk(1)),
          p: on(() => hunk(-1)),
          v: on(() => {
            const file = files[Math.max(0, at)]!;
            const seen = !isViewed(file);
            mark(file, seen);
            if (seen) go(afterViewed(at, files.length));
          }),
        }
      : {},
    { first: true },
  );

  const said = useStore(draft ?? nothing);
  const byPath = useMemo(() => Map.groupBy(said.comments, (c) => c.path), [said.comments]);
  const sentOn = useMemo(() => Map.groupBy(sent, (c) => c.path), [sent]);
  const line = useCallback(
    (file: DiffFile, hunks: readonly Hunk[], asked: LineAt, extend: boolean) => {
      let { side, number } = asked;
      const [first] = linesOf(hunks, { side, from: number, to: number }) ?? [];
      // A line both versions have is the new file's.
      if (first?.kind === "context") [side, number] = ["new", first.new!];
      draft?.set((d) => {
        const { open } = d;
        if (extend && open?.path === file.path && open.side === side) {
          const from = Math.min(open.from, number);
          const to = Math.max(open.to, number);
          return { ...d, open: { ...open, from, to, code: codeOf(hunks, side, from, to) } };
        }
        return {
          ...settle(d),
          open: {
            id: crypto.randomUUID(),
            path: file.path,
            side,
            from: number,
            to: number,
            code: codeOf(hunks, side, number, number),
            text: "",
          },
        };
      });
    },
    [draft],
  );

  // The decision stands above the files. Once they cover it, it goes along with their bar.
  const past = shown.length > 0 && at >= 0;
  const deciding =
    past && (["approve", "merge"] as const).some((d) => job.change.decisions?.includes(d));
  const totals = files.reduce<readonly [number, number]>(
    ([a, d], f) => [a + f.additions, d + f.deletions],
    [0, 0],
  );
  const seen = files.filter(isViewed).length;
  const tree = (
    <FileTree
      files={files}
      current={files[at]?.path ?? null}
      viewed={isViewed}
      comments={said.comments}
      open={openFile}
    />
  );
  return (
    <div
      ref={scroller}
      tabIndex={-1}
      className="relative h-full scroll-pt-22 overflow-y-auto overscroll-contain outline-none [container-type:size] [overflow-anchor:none]"
    >
      <div className="grid max-w-[1700px] grid-cols-[minmax(0,1fr)] md:px-5 lg:grid-cols-[minmax(0,1fr)_17rem] lg:gap-x-6">
        {/* While it still works there is nothing to weigh. */}
        <div ref={proof} className="md:pt-4 lg:col-span-2">
          {job.endedAt && (text || job.change.state !== "none") && (
            <Proof
              job={job}
              diff={diff}
              draft={draft}
              shown={shown}
              text={text}
              openFile={openFile}
            >
              {children}
            </Proof>
          )}
        </div>
        <div
          ref={above}
          className={cn("min-w-0 space-y-4 px-4 py-4 md:px-0", split && "lg:col-span-2")}
        >
          <About job={job} />
        </div>
        {files.length > 1 && !split && (
          <div className="sticky top-0 -mx-2 max-h-[100cqh] self-start overflow-y-auto py-4 max-lg:hidden lg:row-span-2">
            {tree}
          </div>
        )}
        <section
          aria-label="Changed files"
          className={cn("min-w-0 lg:col-start-1", split && "lg:col-span-2")}
        >
          <div
            className="sticky top-0 z-20 flex items-center gap-1.5 border-t bg-background px-4 max-md:border-b md:px-0"
            style={{ height: BAR }}
          >
            <h2 className="flex min-w-0 flex-1 items-center gap-2 font-semibold">
              <span className="shrink-0">
                {files.length ? plural(files.length, "file") : "Files"}
              </span>
              {files.length > 0 && (
                <span className={cn("contents", (mixed || updated) && "max-md:hidden")}>
                  <Lines added={totals[0]} deleted={totals[1]} />
                </span>
              )}
              {seen > 0 && (
                <span className="truncate text-xs font-normal text-muted-foreground">
                  {seen} viewed
                </span>
              )}
              {diff?.live && <Chip tone="info">Last checkpoint</Chip>}
            </h2>
            {mixed && (
              <Button
                size="sm"
                variant="ghost"
                aria-pressed={only === "agents"}
                className="aria-pressed:bg-accent aria-pressed:text-foreground"
                onClick={() => setOnly(only === "agents" ? null : "agents")}
              >
                {agents.length} by the agent
              </Button>
            )}
            {updated && (
              <Button
                size="sm"
                variant="ghost"
                aria-pressed={only === "news"}
                className={cn(
                  "aria-pressed:bg-accent aria-pressed:text-foreground",
                  mixed && "max-md:hidden",
                )}
                onClick={() => setOnly(only === "news" ? null : "news")}
              >
                {news.length} changed since <span className="font-mono">{short(since.head)}</span>
              </Button>
            )}
            {files.length > 0 && (
              <>
                <IconButton
                  label="Choose a file"
                  className={cn(!split && "lg:hidden")}
                  onClick={() => setListed(true)}
                >
                  <Files aria-hidden />
                </IconButton>
                <IconButton
                  label="Ignore white space"
                  aria-pressed={ignoring}
                  className={cn(
                    "aria-pressed:bg-accent aria-pressed:text-foreground",
                    (deciding || mixed || updated) && "max-md:hidden",
                  )}
                  onClick={() => {
                    storage.write("diff.space", !ignoring);
                    setIgnoring(!ignoring);
                  }}
                >
                  <Pilcrow aria-hidden />
                </IconButton>
                {isWide && (
                  <IconButton
                    label={split ? "Show one column" : "Show side by side"}
                    onClick={() => {
                      storage.write("diff.split", !splitting);
                      setSplitting(!splitting);
                    }}
                  >
                    {split ? <Rows2 aria-hidden /> : <Columns2 aria-hidden />}
                  </IconButton>
                )}
              </>
            )}
            {deciding && (
              <>
                <ApproveButton size="sm" job={job} main={shown[0] === "approve"} />
                <MergeButton size="sm" job={job} main={shown[0] === "merge"} />
              </>
            )}
            {(!shown.includes("take") || past) && (
              <span className={cn("contents", deciding && "max-md:hidden")}>
                <TakeAlong size="sm" job={job} main={past && shown[0] === "take"} />
              </span>
            )}
          </div>
          {!diff ? (
            error ? (
              <Failed error={error} retry={refetch} />
            ) : (
              <RowsLoading rows={4} label="Loading files" />
            )
          ) : !files.length ? (
            <p className="px-4 py-8 text-center text-muted-foreground">
              {diff.live ? "No files changed yet." : "No files changed."}
            </p>
          ) : (
            <>
              <Notes
                job={job}
                diff={diff}
                gone={[...sentOn.keys()].filter((path) => !all.some((f) => f.path === path))}
              />
              <div ref={list} className="relative" style={{ height: virtual.getTotalSize() }}>
                {items.map((item) => {
                  const file = files[item.index]!;
                  return (
                    <div
                      key={item.key}
                      data-index={item.index}
                      ref={virtual.measureElement}
                      className="absolute inset-x-0"
                      // Not a transform: the file's name has to stick while its lines scroll.
                      style={{ top: item.start - margin, paddingBottom: GAP }}
                    >
                      <FileCard
                        file={file}
                        hunks={hunksOf(file, ignoring)}
                        ignoring={ignoring}
                        isProtected={diff.protected.includes(file.path)}
                        split={split}
                        open={isOpen(file)}
                        viewed={isViewed(file)}
                        comments={byPath.get(file.path) ?? none}
                        sent={sentOn.get(file.path) ?? none}
                        head={diff.head}
                        writing={said.open?.path === file.path ? said.open : null}
                        draft={draft}
                        toggle={toggle}
                        mark={mark}
                        line={line}
                      />
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </section>
      </div>
      <Dialog open={listed} onClose={() => setListed(false)} title={plural(files.length, "file")}>
        <div className="-mx-2">{tree}</div>
      </Dialog>
    </div>
  );
}
const nothing: Store<Draft> = {
  get: () => empty,
  set: () => {},
  subscribe: () => () => {},
};
const empty: Draft = { text: "", comments: [], quotes: [], files: [], open: null };
const codeOf = (hunks: readonly Hunk[], side: Comment["side"], from: number, to: number) =>
  (linesOf(hunks, { side, from, to }) ?? []).map((l) => l.text).join("\n");

/** Where what is shown differs from what would be merged. */
function Notes({
  job,
  diff,
  gone,
}: {
  job: JobDetail;
  diff: JobDiff;
  /** Files someone commented on that are not changed any more. */
  gone: readonly string[];
}) {
  const { headSha } = job.change;
  const moved = !diff.live && diff.head && headSha && diff.head !== headSha;
  if (!diff.truncated && !moved && !gone.length) return null;
  return (
    <div className="mx-4 mb-3 space-y-1 rounded-lg bg-muted px-3 py-2 md:mx-0">
      {moved && (
        <p>
          These files are the agent&apos;s commit {short(diff.head)}. The branch is at{" "}
          {short(headSha)} now.
        </p>
      )}
      {gone.length > 0 && (
        <p className="wrap-anywhere">
          Commented on, and no longer changed: {gone.map(visibleText).join(", ")}
        </p>
      )}
      {diff.truncated && (
        <p>Part of this change is too large to show. Download the patch for all of it.</p>
      )}
    </div>
  );
}

/** What was asked for, and what the agent says it did. */
function About({ job }: { job: JobDetail }) {
  return (
    <>
      <section aria-label="Request">
        <h2 className="mb-1 text-xs font-semibold text-muted-foreground">Request</h2>
        <Clamped>
          <Markdown text={job.task} className="text-muted-foreground" />
        </Clamped>
      </section>
      <section aria-label="Summary">
        <h2 className="mb-1 text-xs font-semibold text-muted-foreground">
          {job.agent ? `${job.agent.name} says` : "The agent says"}
        </h2>
        {job.summary ? (
          <Markdown text={job.summary} />
        ) : (
          <p className="text-muted-foreground">
            {job.endedAt ? "No final report." : "Still working."}
          </p>
        )}
        {job.files.length > 0 && (
          <div className="mt-3">
            <JobFiles jobId={job.id} files={job.files} />
          </div>
        )}
      </section>
    </>
  );
}
const CLAMP = 96;
function Clamped({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [all, setAll] = useState(false);
  useLayoutEffect(() => {
    const inner = box.current?.firstElementChild;
    if (!inner) return;
    const measure = () => setLong(inner.scrollHeight > CLAMP + 24);
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(inner);
    return () => watch.disconnect();
  }, []);
  return (
    <>
      <div
        ref={box}
        className={cn(long && !all && "overflow-hidden mask-b-from-60%")}
        style={long && !all ? { maxHeight: CLAMP } : undefined}
        {...(long && !all && { inert: true })}
      >
        {children}
      </div>
      {long && (
        <Button size="sm" variant="ghost" className="-ml-3" onClick={() => setAll(!all)}>
          {all ? "Show less" : "Show all"}
        </Button>
      )}
    </>
  );
}

const FileCard = memo(function FileCard({
  file,
  hunks,
  ignoring,
  isProtected,
  split,
  open,
  viewed,
  comments,
  sent,
  head,
  writing,
  draft,
  toggle,
  mark,
  line,
}: {
  file: DiffFile;
  hunks: readonly Hunk[];
  ignoring: boolean;
  isProtected: boolean;
  split: boolean;
  open: boolean;
  viewed: boolean;
  comments: readonly Comment[];
  sent: readonly Sent[];
  /** The commit these lines are from. */
  head: string | null;
  writing: Comment | null;
  draft: Store<Draft> | null;
  toggle: (path: string, open: boolean) => void;
  mark: (file: DiffFile, seen: boolean) => void;
  line: (file: DiffFile, hunks: readonly Hunk[], at: LineAt, extend: boolean) => void;
}) {
  const [letter, color] = statusLetter[file.status];
  const slash = file.path.lastIndexOf("/") + 1;
  const badge = isProtected
    ? "Protected"
    : (unusualFile(file) ??
      (isGenerated(file.path) ? "Generated" : file.byAgent ? "By the agent" : null));
  const all = writing ? [...comments, writing] : comments;
  const standing = all.filter((c) => inPlace(hunks, c));
  const moved = all.filter((c) => !inPlace(hunks, c));
  const answered = sent.map((c) => ({ comment: c, now: whereNow(hunks, c) }));
  const got = ({ comment, now }: (typeof answered)[number]) => (
    <SentNote
      key={comment.id}
      comment={now ? { ...comment, from: now.from, to: now.to } : comment}
      state={head?.startsWith(comment.on) ? "waits" : now ? "same" : "changed"}
    />
  );
  const passedBy = answered.filter((a) => !a.now);
  const covers = ({ side, number }: LineAt) =>
    standing.some((c) => c.side === side && number >= c.from && number <= c.to);
  const note = (c: Comment, isMoved = false) =>
    c === writing ? (
      <CommentEditor key={c.id} comment={c} draft={draft!} />
    ) : (
      <CommentNote key={c.id} comment={c} draft={draft!} moved={isMoved} />
    );
  const below = ({ side, number }: LineAt) => {
    const here = standing.filter((c) => c.side === side && c.to === number);
    const before = answered.filter((a) => a.now && a.comment.side === side && a.now.to === number);
    return here.length || before.length ? (
      <div key={side}>
        {before.map(got)}
        {here.map((c) => note(c))}
      </div>
    ) : null;
  };
  const says = file.binary
    ? "Binary file."
    : file.patch === null
      ? "Too large to show. Download the patch to read it."
      : hunks.length
        ? null
        : ignoring && parsePatch(file.patch).length
          ? "Only white space changed."
          : file.status === "renamed"
            ? "Renamed without other changes."
            : "No lines changed.";
  return (
    <section
      data-file={file.path}
      aria-label={visibleText(file.path)}
      className="border-y bg-card md:rounded-lg md:border-x"
    >
      <div
        className={cn(
          "sticky top-11 z-10 flex h-10 items-center gap-2 bg-tray pr-2 pl-1 md:rounded-t-lg",
          open ? "border-b" : "md:rounded-b-lg",
        )}
      >
        <h3 className="min-w-0 flex-1">
          <button
            type="button"
            data-head
            aria-expanded={open}
            onClick={() => toggle(file.path, !open)}
            className="flex h-8 w-full items-center gap-1.5 rounded-md px-1.5 text-left font-mono text-xs hover:bg-accent"
          >
            <ChevronRight
              className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")}
              aria-hidden
            />
            <span className={cn("shrink-0", color)}>
              <span aria-hidden>{letter}</span>
              <span className="sr-only">{file.status}</span>
            </span>
            {/* The end of a path says which file it is, so the start gives way. */}
            <span
              className="flex min-w-0"
              title={visibleText(
                file.previousPath ? `${file.previousPath} → ${file.path}` : file.path,
              )}
            >
              <span className="min-w-0 shrink-[9] truncate text-muted-foreground">
                {visibleText(file.path.slice(0, slash))}
              </span>
              <span className="min-w-0 truncate font-medium">
                {visibleText(file.path.slice(slash))}
              </span>
            </span>
          </button>
        </h3>
        {badge && <Chip className="max-sm:hidden">{badge}</Chip>}
        <Lines added={file.additions} deleted={file.deletions} />
        <label className="flex h-7 items-center gap-1.5 rounded-md px-1.5 text-xs hover:bg-accent touch:h-10">
          <input
            type="checkbox"
            checked={viewed}
            onChange={(e) => mark(file, e.target.checked)}
            className="size-3.5 accent-(--ink)"
          />
          <span className="max-sm:sr-only">Viewed</span>
        </label>
      </div>
      {open && (
        <div className="overflow-hidden md:rounded-b-lg">
          {badge && badge !== "Generated" && (
            <p className="border-b px-3 py-1.5 text-xs font-medium sm:hidden">{badge}</p>
          )}
          {file.previousPath && (
            <p className="border-b px-3 py-1.5 font-mono text-xs wrap-anywhere text-muted-foreground">
              from {visibleText(file.previousPath)}
            </p>
          )}
          {(moved.length > 0 || passedBy.length > 0) && (
            <div className="border-b">
              {passedBy.map(got)}
              {moved.map((c) => note(c, true))}
            </div>
          )}
          {says ? (
            <p className="px-3 py-3 text-muted-foreground">{says}</p>
          ) : (
            <FileDiff
              path={file.path}
              hunks={hunks}
              split={split}
              {...(draft && {
                onLine: (at: LineAt, extend: boolean) => line(file, hunks, at, extend),
                chosen: covers,
              })}
              after={below}
            />
          )}
        </div>
      )}
    </section>
  );
});
