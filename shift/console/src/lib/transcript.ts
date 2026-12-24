import type { AttemptReason } from "./labels.ts";
import type { JobEventView } from "@lictory/shift-contracts/api";
import { codingTools, type CodingTool } from "@lictory/shift-contracts/profiles";
import { requestedAction } from "@lictory/shift-contracts/requests";
import { titled } from "@lictory/shift-contracts/title";
import { clock } from "./format.ts";
import { deedOf } from "./deeds.ts";

// Turns a job's log into what a person reads. The log is append-only: an item (a command, a message)
// is written again when it changes, and here only its last version counts, at its first place.

/** `from`: the helper it comes from, when it is not the job's own agent. */
type Base = { key: string; seq: number; at: string; from?: string };
export type Step = Base & {
  /** `said`: a helper's words. They are its work for the agent, not an answer to a person. */
  kind: "command" | "tool" | "thinking" | "files" | "subagent" | "said";
  title: string;
  status: "running" | "completed" | "failed";
  input?: unknown;
  output?: string;
  exitCode?: number | null;
  files?: { path: string; kind: string; additions?: number; deletions?: number }[];
  diff?: string;
  /** Who let the agent do it, or did not. */
  allowed?: { by: string; at: string; yes: boolean };
};
export type Entry =
  | Step
  | (Base & {
      kind: "person";
      text: string;
      by: string;
      files?: readonly string[];
      /** Its place among what was sent to the agent. */
      input?: number;
      /** Said while the agent waited for an answer. */
      held?: true;
      /** Why the agent never got it, and whether someone sent it again since. */
      lost?: { why: string; again: boolean };
    })
  /** What a person did in the job's workspace, between what the agent did. */
  | (Base & { kind: "deed"; by: string; did: string; about: string | null; failed: boolean })
  | (Base & { kind: "agent"; text: string })
  /** What the agent handed to people, one after the other. */
  | (Base & { kind: "handed"; files: readonly { id: string; name: string }[] })
  | (Base & { kind: "plan"; text: string })
  | (Base & {
      kind: "request";
      requestKey: string;
      permission: boolean;
      title: string;
      detail: string | null;
      /** The whole command or action, when the title is only its start. */
      code: string | null;
      options: readonly { id: string; label: string }[];
      answer: { by: string; at: string; decision: string; words: string | null } | null;
    })
  | (Base & { kind: "error"; text: string; detail?: string })
  | (Base & { kind: "marker"; tone: "neutral" | "danger" | "success" | "warning"; text: string });

export type Row =
  | { type: "entry"; key: string; entry: Exclude<Entry, Step>; at: string }
  /** Everything below came after the reader's last visit. */
  | { type: "seen"; key: string }
  | {
      type: "group";
      key: string;
      from: string | undefined;
      steps: readonly Step[];
      shown: number;
      live: boolean;
    }
  | { type: "step"; key: string; step: Step; last: boolean };

const stepKinds = new Set<Entry["kind"]>([
  "command",
  "tool",
  "thinking",
  "files",
  "subagent",
  "said",
]);
export const isStep = (entry: Entry): entry is Step => stepKinds.has(entry.kind);
export const requestKey = (generation: number, requestId: string) => `${generation}:${requestId}`;

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const who = (data: Record<string, unknown>) => {
  const by = data.by as { name?: unknown } | undefined;
  return text(by?.name) || "Someone";
};
const status = (value: unknown): Step["status"] =>
  value === "completed" || value === "failed" ? value : "running";
/** Colors and cursor movement a terminal would have used. */
export const plain = (value: string) =>
  value.replace(
    // oxlint-disable-next-line no-control-regex
    /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)?|[@-Z\\-_])/g,
    "",
  );

const attemptText: Record<AttemptReason, string> = {
  start: "Started",
  retry: "Tried again",
  recovery: "Recovered",
  follow_up: "Sent back",
  review: "Review started",
};

type Marker = Extract<Entry, { kind: "marker" }>;
/** What the code host reported about the head commit. Checks that only started are not news. */
function evidence(
  data: Record<string, unknown>,
  marker: (words: string, tone?: Marker["tone"]) => Marker | null,
): Entry | null {
  const items = (Array.isArray(data.items) ? data.items : []) as {
    kind?: string;
    name?: string;
    conclusion?: string;
  }[];
  const names = (kind: string, conclusion: string) =>
    items
      .filter((i) => i.kind === kind && i.conclusion === conclusion)
      .map((i) => i.name)
      .join(", ");
  const has = (kind: string, conclusion: string) =>
    items.some((i) => i.kind === kind && i.conclusion === conclusion);
  const failed = names("check", "failure");
  if (failed) return marker(`Checks failed: ${failed}`, "danger");
  if (has("review", "failure"))
    return marker(`Changes requested by ${names("review", "failure")}`, "warning");
  if (has("agent_review", "failure"))
    return marker("The reviewing agent asks for changes", "warning");
  if (has("approval", "success")) return marker("Approved in Shift", "success");
  if (has("review", "success"))
    return marker(`Approved by ${names("review", "success")}`, "success");
  if (has("agent_review", "success")) return marker("Approved by the reviewing agent", "success");
  const passed = names("check", "success");
  return passed ? marker(`Checks passed: ${passed}`, "success") : null;
}

const versions = (agents: unknown) =>
  Array.isArray(agents)
    ? agents
        .map((a: { id: CodingTool; version: unknown }) => {
          return ` · ${codingTools[a.id]?.label ?? a.id} ${text(a.version)}`;
        })
        .join("")
    : "";
const without = (missing: unknown) =>
  Array.isArray(missing)
    ? missing
        .map((m: { name?: unknown; why?: unknown }) => `. Without ${text(m.name)}: ${text(m.why)}`)
        .join("")
        .replace(/\.$/, "")
    : "";

function read(event: JobEventView, task: string): Entry | null {
  const { data, at, generation, seq, type } = event;
  const item = text(data.itemId);
  const from = text((data.agent as { name?: unknown } | undefined)?.name);
  const base = {
    key: item ? `${generation}:${type}:${item}` : `#${seq}`,
    seq,
    at,
    ...(from && { from }),
  };
  const marker = (words: string, tone: Marker["tone"] = "neutral"): Marker | null =>
    words ? { ...base, kind: "marker", tone, text: words } : null;
  switch (type) {
    case "message": {
      // The name an agent gave its change stands above, as the name of the job.
      const words = from ? text(data.text) : titled(text(data.text)).rest;
      if (!words.trim()) return null;
      return from
        ? {
            ...base,
            kind: "said",
            title: words.trim().split("\n")[0]!,
            status: "completed",
            output: words,
          }
        : { ...base, kind: "agent", text: words };
    }
    case "file":
      return { ...base, kind: "handed", files: [{ id: text(data.id), name: text(data.name) }] };
    case "person_message":
      return {
        ...base,
        kind: "person",
        text: text(data.text),
        by: who(data),
        ...(typeof data.input === "number" && { input: data.input }),
        ...(data.held === true && { held: true }),
        ...(Array.isArray(data.attachments) && {
          files: data.attachments.map(text).filter(Boolean),
        }),
      };
    case "reasoning":
      return text(data.text).trim()
        ? {
            ...base,
            kind: "thinking",
            title: "Thinking",
            status: "completed",
            output: text(data.text),
          }
        : null;
    case "command":
      return {
        ...base,
        kind: "command",
        title: text(data.command),
        status: status(data.status),
        exitCode: typeof data.exitCode === "number" ? data.exitCode : null,
        ...(text(data.output) && { output: plain(text(data.output)) }),
      };
    case "tool":
      if (data.by)
        return {
          ...base,
          kind: "deed",
          by: who(data),
          ...deedOf(text(data.name), data.input),
          failed: data.status === "failed",
        };
      return {
        ...base,
        kind: "tool",
        title: text(data.name) || "Tool",
        status: status(data.status),
        ...(data.input !== undefined && { input: data.input }),
        ...(text(data.output) && { output: plain(text(data.output)) }),
      };
    case "file_change": {
      const files = (Array.isArray(data.files) ? data.files : []) as NonNullable<Step["files"]>;
      if (!files.length) return null;
      return {
        ...base,
        kind: "files",
        title: files.length === 1 ? files[0]!.path : `${files.length} files`,
        status: typeof data.failed === "string" ? "failed" : "completed",
        files,
        ...(text(data.failed) && { output: plain(text(data.failed)) }),
        ...(text(data.diff) && { diff: text(data.diff) }),
      };
    }
    case "subagent":
      return {
        ...base,
        kind: "subagent",
        title: [text(data.name), text(data.title)].filter(Boolean).join(": ") || "Subagent",
        status: /fail|error/i.test(text(data.status))
          ? "failed"
          : /complete|done|finish|idle|success/i.test(text(data.status))
            ? "completed"
            : "running",
      };
    case "plan":
      return text(data.text).trim() ? { ...base, kind: "plan", text: text(data.text) } : null;
    case "request": {
      const title = text(data.title);
      const code = data.kind === "permission" ? requestedAction(data.action) : null;
      const detail = text(data.detail);
      return {
        ...base,
        kind: "request",
        requestKey: requestKey(generation, text(data.requestId)),
        permission: data.kind === "permission",
        title,
        detail: detail && detail !== title && !code?.startsWith(detail) ? detail : null,
        code: code === title ? null : code,
        options: Array.isArray(data.options) ? data.options : [],
        answer: null,
      };
    }
    case "error":
      return {
        ...base,
        kind: "error",
        ...(data.detail && typeof data.detail === "string" ? { detail: data.detail } : {}),
        text: text(data.message) || "The agent reported an error.",
      };
    case "created":
      // The task opens the conversation, as what the person asked for.
      return { ...base, kind: "person", text: task, by: who(data) };
    case "assigned": {
      const reason = text(data.reason) as AttemptReason;
      return marker(
        `${attemptText[reason] ?? "Started"} on ${text(data.machine) || "a machine"}${versions(data.agents)}${generation > 1 ? ` · attempt ${generation}` : ""}${without(data.missingHelpers)}`,
      );
    }
    case "status":
      if (data.resumedAt)
        return marker(`Went back to the checkpoint of ${clock(text(data.resumedAt))}`);
      return null;
    case "interrupted":
      return marker(`${who(data)} interrupted the agent`);
    case "undelivered":
      return marker(text(data.message), "warning");
    case "lost":
      return marker(`${text(data.machine) || "The machine"} stopped responding`, "warning");
    case "state":
      switch (text(data.step)) {
        case "hold":
          return marker(text(data.reason) || "Held", "warning");
        case "resume":
          return marker(`${who(data)} resumed this job`);
        case "cancel":
          return marker(`${who(data)} canceled this job`);
        case "retry":
          return marker(`${who(data)} asked for another try`);
        case "finish":
          return data.to === "failed"
            ? marker("Failed", "danger")
            : marker(text(data.reason) || "Finished", data.reason ? "neutral" : "success");
        case "requeue":
          return data.to === "queued"
            ? marker(text(data.reason) || "Back in the queue")
            : marker(text(data.reason) || "Stopped", "danger");
        default:
          return null;
      }
    case "evidence":
      return evidence(data, marker);
    case "change":
      return marker(text(data.text));
    default:
      return null;
  }
}

/** What became of the steps nobody reported on when their attempt or the job was over. */
function ends({ type, data }: JobEventView): Step["status"] | null {
  if (type === "lost" || type === "assigned") return "failed";
  if (type !== "state") return null;
  if (data.to === "completed") return "completed";
  return data.to === "failed" || data.to === "canceled" ? "failed" : null;
}

type Request = Extract<Entry, { kind: "request" }>;
/** Says on a command who decided about it, in place of an entry of its own. Returns those entries. */
function decidedSteps(entries: Entry[], joined: WeakMap<Step, Step>): Set<Entry> {
  const spent = new Set<Entry>();
  const waiting = entries.flatMap((entry, i) =>
    entry.kind === "request" && entry.permission && entry.answer && !entry.answer.words
      ? [[entry, i] as const]
      : [],
  );
  for (const [request, at] of waiting) {
    const { answer, code, title } = request as Request & { answer: object };
    const generation = request.requestKey.split(":")[0];
    // Some tools name the command first and ask then, others the other way round.
    const [index] = entries
      .flatMap((entry, i) =>
        entry.kind === "command" &&
        !entry.allowed &&
        entry.key.startsWith(`${generation}:`) &&
        entry.title.trim() === (code ?? title).trim()
          ? [i]
          : [],
      )
      .toSorted((a, b) => Math.abs(a - at) - Math.abs(b - at));
    if (index === undefined) continue;
    const step = entries[index] as Step;
    const allowed = { by: answer!.by, at: answer!.at, yes: answer!.decision !== "deny" };
    // The same object while nothing changes, so its row does not render again.
    const before = joined.get(step);
    const next = before?.allowed?.at === allowed.at ? before : { ...step, allowed };
    joined.set(step, next);
    entries[index] = next;
    spent.add(request);
  }
  return spent;
}

const same = (a: Entry, b: Entry) => a.kind === b.kind && a.key === b.key;

/** Reuses the entry of an event it has read before, so rows that did not change do not render again. */
export function createReader(task: string) {
  const known = new WeakMap<JobEventView, Entry | null>();
  const joined = new WeakMap<Step, Step>();
  return (events: readonly JobEventView[]): Entry[] => {
    const entries: Entry[] = [];
    const place = new Map<string, number>();
    for (const event of events) {
      const over = ends(event);
      if (over)
        entries.forEach((entry, i) => {
          if (isStep(entry) && entry.status === "running") entries[i] = { ...entry, status: over };
        });
      if (event.type === "request_answered") {
        const key = requestKey(Number(event.data.generation), text(event.data.requestId));
        const index = entries.findLastIndex((e) => e.kind === "request" && e.requestKey === key);
        const asked = entries[index];
        if (asked?.kind === "request") {
          const ids = Array.isArray(event.data.optionIds) ? event.data.optionIds : [];
          const chosen = asked.options
            .filter((o) => ids.includes(o.id))
            .map((o) => o.label)
            .join(", ");
          entries[index] = {
            ...asked,
            answer: {
              by: who(event.data),
              at: event.at,
              decision: text(event.data.decision),
              // What a permission's option is called repeats the decision.
              words:
                [event.data.decision === "answer" && chosen, text(event.data.text)]
                  .filter(Boolean)
                  .join("\n") || null,
            },
          };
        }
        continue;
      }
      if (event.type === "undelivered") {
        const index = entries.findLastIndex(
          (e) => e.kind === "person" && e.input === event.data.input,
        );
        const sent = entries[index];
        if (sent?.kind === "person") {
          entries[index] = { ...sent, lost: { why: text(event.data.message), again: false } };
          continue;
        }
      }
      let entry = known.get(event);
      if (entry === undefined) {
        entry = read(event, task);
        known.set(event, entry);
      }
      if (!entry) continue;
      if (entry.kind === "person") {
        const words = entry.text;
        entries.forEach((e, i) => {
          if (e.kind === "person" && e.lost && e.text === words)
            entries[i] = { ...e, lost: { ...e.lost, again: true } };
        });
      }
      const last = entries.at(-1);
      if (entry.kind === "handed" && last?.kind === "handed") {
        entries[entries.length - 1] = { ...last, files: [...last.files, ...entry.files] };
        continue;
      }
      const index = place.get(entry.key);
      if (index !== undefined && same(entries[index]!, entry)) {
        entries[index] = { ...entry, at: entries[index]!.at, seq: entries[index]!.seq };
        continue;
      }
      place.set(entry.key, entries.length);
      entries.push(entry);
    }
    const spent = decidedSteps(entries, joined);
    // Some tools also print the API error as the final message. Details already holds it.
    return entries.filter((entry, i) => {
      const next = entries[i + 1];
      if (spent.has(entry)) return false;
      return !(
        entry.kind === "agent" &&
        next?.kind === "error" &&
        entry.text.trim() === next.detail?.trim()
      );
    });
  };
}

const repeats = (a: Extract<Entry, { kind: "deed" }>, b: Entry | undefined) =>
  b?.kind === "deed" &&
  (["by", "did", "about", "failed"] as const).every((field) => a[field] === b[field]);

const TAIL = 5;
const FAILED = 3;
/**
 * Groups what the agent did between two messages, and what each helper did, under its own name. A
 * finished group is one line until opened, except for what failed in it.
 */
export function layOut(
  entries: readonly Entry[],
  {
    live,
    toggled,
    seen = Infinity,
  }: { live: boolean; toggled: ReadonlySet<string>; seen?: number },
): Row[] {
  const rows: Row[] = [];
  let news = seen < Infinity;
  for (let i = 0; i < entries.length;) {
    const entry = entries[i]!;
    if (news && entry.seq > seen) {
      if (rows.length) rows.push({ type: "seen", key: "seen" });
      news = false;
    }
    if (!isStep(entry)) {
      rows.push({ type: "entry", key: entry.key, entry, at: entry.at });
      i++;
      // An editor saves again and again. Once says it.
      while (entry.kind === "deed" && repeats(entry, entries[i])) i++;
      continue;
    }
    let end = i;
    while (end < entries.length && isStep(entries[end]!)) end++;
    const working = live && end === entries.length;
    for (const [from, steps] of Map.groupBy(entries.slice(i, end) as Step[], (s) => s.from)) {
      const key = `g:${steps[0]!.key}`;
      // One step says as much as a header about one step would.
      const single = steps.length === 1 && !from;
      const shown =
        single || toggled.has(key)
          ? steps
          : working
            ? steps.slice(from ? -1 : -TAIL)
            : steps.filter((s) => s.status === "failed").slice(-FAILED);
      if (!single)
        rows.push({ type: "group", key, from, steps, shown: shown.length, live: working });
      shown.forEach((step, n) =>
        rows.push({ type: "step", key: step.key, step, last: n === shown.length - 1 }),
      );
    }
    i = end;
  }
  return rows;
}

export function summarize(steps: readonly Step[]): { text: string; failed: number } {
  const n = (kind: Step["kind"]) => steps.filter((s) => s.kind === kind).length;
  const files = new Set(
    steps.flatMap((s) => (s.status !== "failed" && s.files?.map((f) => f.path)) || []),
  );
  const parts = [
    [files.size, "edited", "file"],
    [n("command"), "ran", "command"],
    [n("tool"), "used", "tool"],
    [n("subagent"), "started", "subagent"],
  ] as const;
  const words = parts
    .filter(([count]) => count > 0)
    .map(([count, verb, what]) =>
      what === "tool"
        ? `${count} tool ${count === 1 ? "call" : "calls"}`
        : `${verb} ${count} ${what}${count === 1 ? "" : "s"}`,
    )
    .join(", ");
  const sentence = words || (n("said") ? "Reported" : "Thinking");
  return {
    text: sentence[0]!.toUpperCase() + sentence.slice(1),
    failed: steps.filter((s) => s.status === "failed").length,
  };
}
