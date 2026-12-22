import type { AttemptReason } from "./labels.ts";
import type { JobEventView } from "@lictory/shift-contracts/api";
import { deedOf } from "./deeds.ts";

// Turns a job's log into what a person reads. The log is append-only: an item (a command, a message)
// is written again when it changes, and here only its last version counts, at its first place.

/** `from`: the helper it comes from, when it is not the job's own agent. */
type Base = { key: string; at: string; from?: string };
export type Step = Base & {
  kind: "command" | "tool" | "thinking" | "files" | "subagent" | "checkpoint";
  title: string;
  status: "running" | "completed" | "failed";
  input?: unknown;
  output?: string;
  exitCode?: number | null;
  files?: { path: string; kind: string; additions?: number; deletions?: number }[];
};
export type Entry =
  | Step
  | (Base & { kind: "person"; text: string; by: string; files?: readonly string[] })
  /** What a person did in the job's workspace, between what the agent did. */
  | (Base & { kind: "deed"; by: string; did: string; about: string | null; failed: boolean })
  | (Base & { kind: "agent"; text: string })
  | (Base & { kind: "plan"; text: string })
  | (Base & {
      kind: "request";
      requestKey: string;
      title: string;
      detail: string | null;
      answer: { by: string; decision: string; text: string | null } | null;
    })
  | (Base & { kind: "error"; text: string })
  | (Base & { kind: "marker"; tone: "neutral" | "danger" | "success" | "warning"; text: string });

export type Row =
  | { type: "entry"; key: string; entry: Exclude<Entry, Step>; at: string }
  | { type: "group"; key: string; steps: readonly Step[]; shown: number; live: boolean }
  | { type: "step"; key: string; step: Step; last: boolean };

const stepKinds = new Set<Entry["kind"]>([
  "command",
  "tool",
  "thinking",
  "files",
  "subagent",
  "checkpoint",
]);
const isStep = (entry: Entry): entry is Step => stepKinds.has(entry.kind);
export const requestKey = (generation: number, externalId: string) => `${generation}:${externalId}`;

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
    at,
    ...(from && { from }),
  };
  const marker = (words: string, tone: Marker["tone"] = "neutral"): Marker | null =>
    words ? { ...base, kind: "marker", tone, text: words } : null;
  switch (type) {
    case "message":
      return text(data.text).trim() ? { ...base, kind: "agent", text: text(data.text) } : null;
    case "person_message":
      return {
        ...base,
        kind: "person",
        text: text(data.text),
        by: who(data),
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
        status: "completed",
        files,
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
    case "checkpoint":
      return {
        ...base,
        kind: "checkpoint",
        title: `Checkpoint ${text(data.sha).slice(0, 7)}`,
        status: "completed",
      };
    case "plan":
      return text(data.text).trim() ? { ...base, kind: "plan", text: text(data.text) } : null;
    case "request":
      return {
        ...base,
        kind: "request",
        requestKey: requestKey(generation, text(data.requestId)),
        title: text(data.title),
        detail: text(data.detail) || null,
        answer: null,
      };
    case "error":
      return { ...base, kind: "error", text: text(data.message) || "The agent reported an error." };
    case "status": {
      const words = {
        preparing: "Preparing the workspace",
        setup: "Running setup",
        publishing: "Publishing the branch",
      }[text(data.phase)];
      return words ? marker(text(data.message) || words) : null;
    }
    case "created":
      // The task opens the conversation, as what the person asked for.
      return { ...base, kind: "person", text: task, by: who(data) };
    case "assigned": {
      const reason = text(data.reason) as AttemptReason;
      return marker(
        `${attemptText[reason] ?? "Started"} on ${text(data.node) || "a node"}${generation > 1 ? ` · attempt ${generation}` : ""}${without(data.missingHelpers)}`,
      );
    }
    case "lost":
      return marker(`${text(data.node) || "The node"} stopped responding`, "warning");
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
          return data.to === "failed" ? marker("Failed", "danger") : marker("Finished", "success");
        case "requeue":
          return data.to === "queued"
            ? marker("Back in the queue from the last checkpoint")
            : marker("Stopped after losing several nodes", "danger");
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

const same = (a: Entry, b: Entry) => a.kind === b.kind && a.key === b.key;

/** Reuses the entry of an event it has read before, so rows that did not change do not render again. */
export function createReader(task: string) {
  const known = new WeakMap<JobEventView, Entry | null>();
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
        const key = requestKey(Number(event.data.generation), text(event.data.externalId));
        const index = entries.findLastIndex((e) => e.kind === "request" && e.requestKey === key);
        const asked = entries[index];
        if (asked?.kind === "request")
          entries[index] = {
            ...asked,
            answer: {
              by: who(event.data),
              decision: text(event.data.decision),
              text: text(event.data.text) || null,
            },
          };
        continue;
      }
      let entry = known.get(event);
      if (entry === undefined) {
        entry = read(event, task);
        known.set(event, entry);
      }
      if (!entry) continue;
      const index = place.get(entry.key);
      if (index !== undefined && same(entries[index]!, entry)) {
        entries[index] = { ...entry, at: entries[index]!.at };
        continue;
      }
      place.set(entry.key, entries.length);
      entries.push(entry);
    }
    return entries;
  };
}

const repeats = (a: Extract<Entry, { kind: "deed" }>, b: Entry | undefined) =>
  b?.kind === "deed" &&
  (["by", "did", "about", "failed"] as const).every((field) => a[field] === b[field]);

const TAIL = 5;
/** Groups what the agent did between two messages. A finished group is one line until opened. */
export function layOut(
  entries: readonly Entry[],
  { live, toggled }: { live: boolean; toggled: ReadonlySet<string> },
): Row[] {
  const rows: Row[] = [];
  for (let i = 0; i < entries.length;) {
    const entry = entries[i]!;
    if (!isStep(entry)) {
      rows.push({ type: "entry", key: entry.key, entry, at: entry.at });
      i++;
      // An editor saves again and again. Once says it.
      while (entry.kind === "deed" && repeats(entry, entries[i])) i++;
      continue;
    }
    let end = i;
    while (end < entries.length && isStep(entries[end]!)) end++;
    const steps = entries.slice(i, end) as Step[];
    const working = live && end === entries.length;
    const key = `g:${steps[0]!.key}`;
    const single = steps.length === 1;
    // One step says as much as a header about one step would.
    const shown = single
      ? 1
      : toggled.has(key)
        ? steps.length
        : working
          ? Math.min(TAIL, steps.length)
          : 0;
    if (!single) rows.push({ type: "group", key, steps, shown, live: working });
    steps
      .slice(steps.length - shown)
      .forEach((step, n) =>
        rows.push({ type: "step", key: step.key, step, last: n === shown - 1 }),
      );
    i = end;
  }
  return rows;
}

export function summarize(steps: readonly Step[]): { text: string; failed: number } {
  const n = (kind: Step["kind"]) => steps.filter((s) => s.kind === kind).length;
  const files = new Set(steps.flatMap((s) => s.files?.map((f) => f.path) ?? []));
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
  const sentence = words || (n("thinking") ? "Thinking" : "Checkpoint");
  return {
    text: sentence[0]!.toUpperCase() + sentence.slice(1),
    failed: steps.filter((s) => s.status === "failed").length,
  };
}
