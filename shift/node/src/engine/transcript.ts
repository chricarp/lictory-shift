import { createHash } from "node:crypto";
import { eventLimits, type NodeEventType, type Usage } from "@lictory/shift-contracts/events";
import { decidesOnce } from "@lictory/shift-contracts/requests";
import { readPatch } from "./patch.ts";
import type {
  BackgroundTask,
  Projection,
  ProviderThread,
  ProviderTurn,
  Question,
  Run,
  RuntimeRequest,
  StreamItem,
  TurnItem,
} from "./protocol.ts";

/** The engine's ids are longer than the log takes and mean nothing outside it. */
export const shortId = (id: string) =>
  createHash("sha256").update(id).digest("base64url").slice(0, 22);

const active = new Set<Run["status"]>(["preparing", "queued", "starting", "running", "waiting"]);
const ended = new Set<TurnItem["status"]>(["completed", "failed", "cancelled", "interrupted"]);
const settled = (status: TurnItem["status"]) =>
  status === "completed" ? "completed" : ended.has(status) ? "failed" : "running";
const named = (name: string | undefined) => (name ? { name } : {});
const words = (value: unknown): string =>
  typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value, null, 2);

export const signInRefusal = {
  message: "The agent's sign-in was refused. Check its models in Settings, then try again.",
  signInRefused: true,
};
/** What the engine says of a refused sign-in tells people to use its own app. */
const ours = (text: string) =>
  /could not authenticate|not signed in|auth login/i.test(text)
    ? signInRefusal
    : { message: text.slice(0, 4000) };
/** Room for a diff beside the list of files in one event. A file whose diff does not fit has only its counts. */
const MAX_DIFF = 10_000;
const MAX_OPTIONS = 20;

/** A person's answer as the engine takes it. */
export function answerTo(
  question: Question,
  { optionIds, text }: { optionIds: string[]; text: string | null },
): string | string[] {
  const chosen = optionIds.flatMap((n) => {
    const option = question.options[Number(n)];
    return option ? [option.value ?? option.label] : [];
  });
  const written = text?.trim();
  if (question.multiSelect) return written ? [...chosen, written] : chosen;
  return written || (chosen[0] ?? "");
}

export type OpenRequest =
  | { kind: "permission"; engineId: string; command: string | null; options: Set<string> }
  | { kind: "question"; engineId: string; question: Question; all: Question[] };

export type TranscriptPort = {
  /** False: the log cannot hold it as it is. */
  emit(type: NodeEventType, data: Record<string, unknown>): boolean;
  /** Text that still grows: hides a secret that has only arrived in part. */
  partial(text: string): string;
  /** An item with everything the stream left out. Null: the engine no longer has it. */
  item(id: string): Promise<TurnItem | null>;
  /** The name of the helper that runs on this instance, if it is one. */
  helper(instanceId: string | undefined): string | undefined;
  /** Answers no to a request nobody can decide about. */
  refuse(engineId: string, why: string, questions?: Question[]): void;
  /** Something changed that may start or end the agent's turn. */
  changed(): void;
  checkpoint(): void;
  workspace: string;
};

/** What a request without options offers. The engine leaves them to who shows it, as for Claude Code's commands. */
const usual = [
  { decision: "accept", label: "Approve" },
  { decision: "decline", label: "Decline" },
];

/** The engine's own preparation of the folder, shown as a command. */
const preparation = (item: TurnItem) => item.id.includes("workspace-preparation");

/** Reads an engine's thread and writes the job's log. The same input twice writes nothing twice. */
export class Transcript {
  readonly #port: TranscriptPort;
  readonly #runs = new Map<string, Run>();
  readonly #requests = new Map<string, RuntimeRequest["status"]>();
  readonly #usage = new Map<string, ProviderTurn>();
  readonly #background = new Map<string, BackgroundTask[]>();
  readonly #written = new Map<string, string>();
  readonly #changed = new Set<string>();
  /** When a growing text was last written, and how long to wait before the next time. */
  readonly #growing = new Map<string, { at: number; wait: number }>();
  readonly #open = new Map<string, OpenRequest>();
  /** Requests answered from the console, which knows it. */
  readonly #approved = new Map<string, string>();
  readonly #answered = new Set<string>();
  /** What an earlier attempt's log has already. Null until the first snapshot says what that is. */
  #past: Set<string> | null;
  #fetching: Promise<unknown> = Promise.resolve();
  /** The agent's last message: a job's summary. */
  summary: string | null = null;
  #summaryAt = -1;
  lastError: string | null = null;

  /** `resumed`: the thread began in an earlier attempt. */
  constructor(port: TranscriptPort, resumed = false) {
    this.#port = port;
    this.#past = resumed ? null : new Set();
  }
  /** Whether an agent did anything in the conversation of an earlier attempt. If not, it may never have heard of the job. */
  begun = false;
  /** Whether what is new can be told from what is not. */
  get ready(): boolean {
    return this.#past !== null;
  }

  read(item: StreamItem): void {
    if (item.kind === "snapshot") this.#snapshot(item.projection);
    else if (item.kind === "event") this.#event(item.event.type, item.event.payload);
    else return;
    this.#port.changed();
  }

  #snapshot(p: Projection) {
    for (const run of p.runs) this.#runs.set(run.id, run);
    if (!this.#past) {
      this.#past = new Set([...p.turnItems, ...p.providerTurns].map((past) => past.id));
      this.begun = p.turnItems.some(
        (i) => !["user_message", "error", "system_notice"].includes(i.type) && !preparation(i),
      );
      return;
    }
    for (const request of p.runtimeRequests) this.#runtimeRequest(request);
    for (const turn of p.providerTurns) this.#usage.set(turn.id, turn);
    for (const thread of p.providerThreads) this.#thread(thread);
    for (const item of p.turnItems) this.#item(item);
  }
  #event(type: string, payload: unknown) {
    if (type === "run.created" || type === "run.updated") {
      const run = payload as Run;
      this.#runs.set(run.id, run);
    } else if (type === "turn-item.updated") this.#item(payload as TurnItem);
    else if (type === "runtime-request.updated") {
      const request = payload as RuntimeRequest;
      this.#runtimeRequest(request);
    } else if (type === "provider-turn.updated") {
      const turn = payload as ProviderTurn;
      this.#usage.set(turn.id, turn);
    } else if (type === "provider-thread.updated") this.#thread(payload as ProviderThread);
  }
  #runtimeRequest(request: RuntimeRequest) {
    this.#requests.set(request.id, request.status);
    if (request.status === "pending") return;
    this.#close(request.id);
  }
  /** A person in the workspace can answer without using the console inbox. */
  #close(engineId: string) {
    for (const [id, open] of this.#open) {
      if (open.engineId !== engineId) continue;
      this.#open.delete(id);
      if (this.#answered.has(engineId)) continue;
      this.#port.emit("request_withdrawn", { requestId: id });
      // A quiet agent stays one that waits for a message.
      if (this.activeRun) this.#port.emit("status", { phase: "working" });
    }
  }

  #thread(thread: ProviderThread) {
    this.#background.set(thread.id, thread.pendingBackgroundTasks ?? []);
  }

  /** Without the turns held back: those start with the next message, not by themselves. */
  get #turns(): Run[] {
    return [...this.#runs.values()].filter((run) => run.status !== "queued" || !run.queueHeld);
  }
  /** The turn that runs, waits or will start next. */
  get activeRun(): Run | null {
    return this.#turns.find((run) => active.has(run.status)) ?? null;
  }
  get lastRun(): Run | null {
    return this.#turns.toSorted((a, b) => b.ordinal - a.ordinal)[0] ?? null;
  }
  /** What the agent left running. */
  get background(): BackgroundTask[] {
    return [...this.#background.values()].flat();
  }
  get usage(): Usage | null {
    const total = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
    let known = false;
    for (const { id, turnTokenUsage: u } of this.#usage.values()) {
      if (this.#past?.has(id) || !u || u.usageStatus === "unavailable") continue;
      known = true;
      total.inputTokens += (u.inputTokens ?? 0) + (u.otherUsage?.inputTokens ?? 0);
      total.outputTokens += (u.outputTokens ?? 0) + (u.otherUsage?.outputTokens ?? 0);
      total.cachedInputTokens += u.cachedInputTokens ?? 0;
    }
    return known ? total : null;
  }
  /** Resolves when everything read so far is written. */
  async written(): Promise<void> {
    await this.#fetching;
  }
  request(id: string): OpenRequest | null {
    const open = this.#open.get(id);
    return open && this.#pending(open.engineId) ? open : null;
  }
  answered(engineId: string, approved = false): void {
    if (approved)
      for (const request of this.#open.values())
        if (request.engineId === engineId && request.kind === "permission" && request.command)
          this.#approved.set(engineId, request.command);
    this.#answered.add(engineId);
  }
  /** The engine did not take the answer. */
  unanswered(engineId: string): void {
    this.#answered.delete(engineId);
    this.#approved.delete(engineId);
  }
  #pending(engineId: string) {
    return (this.#requests.get(engineId) ?? "pending") === "pending";
  }

  #waits(engineId: string) {
    return this.#pending(engineId) && !this.#answered.has(engineId);
  }

  #write(key: string, type: NodeEventType, data: Record<string, unknown>) {
    // Its digest: the outputs of a long job do not fit in memory.
    const now = createHash("sha256").update(JSON.stringify(data)).digest("base64url");
    if (this.#written.get(key) === now) return;
    this.#written.set(key, now);
    this.#port.emit(type, data);
  }

  /** Whether to write a text that still grows: soon at first, then ever less often, so its log stays small. */
  #due(id: string): boolean {
    const now = Date.now();
    const last = this.#growing.get(id) ?? { at: now - 1000, wait: 1000 };
    if (now - last.at < last.wait) return false;
    this.#growing.set(id, { at: now, wait: Math.min(last.wait * 2, 60_000) });
    return true;
  }

  /** One event per part, because the log bounds each. */
  #text(type: "message" | "reasoning" | "plan", id: string, text: string, done: boolean) {
    if (!done && !this.#due(id)) return;
    const shown = done ? text : this.#port.partial(text);
    const parts = Math.max(1, Math.ceil(shown.length / eventLimits.text));
    for (let i = 0; i < parts; i++) {
      const itemId = i ? `${id}.${i + 1}` : id;
      const part = shown.slice(i * eventLimits.text, (i + 1) * eventLimits.text);
      if (part.trim())
        this.#write(itemId, type, { itemId, text: part, ...(!done && { partial: true }) });
    }
  }

  #path(path: string): string {
    const prefix = `${this.#port.workspace}/`;
    return (path.startsWith(prefix) ? path.slice(prefix.length) : path).slice(0, 1000);
  }

  #item(item: TurnItem) {
    if (this.#past?.has(item.id)) return;
    const id = shortId(item.id);
    const done = ended.has(item.status);
    switch (item.type) {
      case "assistant_message":
        // Updates of an earlier message may arrive after the last one.
        if (done && item.text.trim() && item.ordinal >= this.#summaryAt) {
          this.summary = item.text;
          this.#summaryAt = item.ordinal;
        }
        return this.#text("message", id, item.text, done && !item.streaming);
      case "reasoning":
        return this.#text("reasoning", id, item.text, done);
      case "proposed_plan":
        return this.#text("plan", id, item.markdown, done && !item.streaming);
      case "todo_list":
        return this.#write(id, "plan", {
          itemId: id,
          text: item.steps
            .map((s) => `- [${s.status === "completed" ? "x" : " "}] ${s.text}`)
            .join("\n"),
        });
      case "command_execution":
      case "dynamic_tool":
        if (preparation(item)) return;
        if (!done || !item.outputOmitted) return this.#step(id, item);
        return this.#whole(item, (whole) => this.#step(id, whole));
      case "file_search":
        return this.#tool(id, {
          itemId: id,
          name: "Search files",
          input: { pattern: item.pattern ?? "" },
          ...(item.results && { output: `${item.results.length} results` }),
          status: settled(item.status),
        });
      case "web_search":
        return this.#tool(id, {
          itemId: id,
          name: "Search the web",
          input: { queries: item.patterns ?? [] },
          ...(item.results && { output: words(item.results) }),
          status: settled(item.status),
        });
      case "file_change":
        if (!["completed", "failed"].includes(item.status) || this.#changed.has(id)) return;
        this.#changed.add(id);
        return this.#whole(item, (whole) => this.#files(id, whole));
      case "subagent":
        return this.#write(id, "subagent", {
          itemId: id,
          ...named(this.#port.helper(item.providerInstanceId)),
          title: (item.title || item.prompt.split("\n")[0] || "Subagent").slice(0, 400),
          codingTool: item.driver,
          status: item.status,
        });
      case "approval_request":
        return this.#permission(id, item);
      case "user_input_request":
        return this.#questions(id, item);
      case "system_notice":
        if (item.level === "error")
          this.#write(id, "error", { ...ours(item.message), retryable: false });
        return;
      case "error": {
        const said = ours(item.failure.message);
        this.lastError = said.message;
        const retryable = item.failure.retryable ?? false;
        return this.#write(id, "error", { ...said, retryable });
      }
    }
  }

  /** Reads what the stream left out. Later items may overtake it; the log keeps items apart by id. */
  #whole<Item extends TurnItem>(item: Item, write: (item: Item) => void) {
    this.#fetching = Promise.all([
      this.#fetching,
      this.#port.item(item.id).then(
        // An answer that is not this item, ended, must not leave its step running for ever.
        (whole) =>
          write(whole?.type === item.type && ended.has(whole.status) ? (whole as Item) : item),
        () => write(item),
      ),
    ]);
  }

  #files(id: string, item: Extract<TurnItem, { type: "file_change" }>) {
    const kinds: Record<string, string> = {
      create: "add",
      add: "add",
      delete: "delete",
      move: "rename",
    };
    const changes: { path: string; oldPath?: string; operation?: string }[] = item.changes?.length
      ? item.changes
      : [{ path: item.fileName, ...(item.operation && { operation: item.operation }) }];
    if (item.status === "failed") {
      const files = changes
        .slice(0, 500)
        .map((c) => ({ path: this.#path(c.path), kind: kinds[c.operation ?? ""] ?? "modify" }));
      // The coding tool's own words stand where the diff would.
      const why = (item.diffStr ?? "").replaceAll(/<\/?tool_use_error>/g, "").trim();
      return void this.#write(id, "file_change", { files, failed: why.slice(0, 2000) });
    }
    const patches = readPatch(item.diffStr ?? "");
    const files: Record<string, unknown>[] = [];
    let diff = "";
    for (const c of changes.slice(0, 500)) {
      const patch =
        changes.length === 1
          ? patches?.length === 1
            ? patches[0]
            : undefined
          : patches?.find((f) => f.path !== null && [c.path, c.oldPath].includes(f.path));
      const { additions = patch?.additions, deletions = patch?.deletions } =
        changes.length === 1 ? item : {};
      const path = this.#path(c.path);
      files.push({
        path,
        kind: c.oldPath ? "rename" : (kinds[c.operation ?? ""] ?? "modify"),
        ...(additions !== undefined && deletions !== undefined && { additions, deletions }),
      });
      if (!patch || path.includes("\n")) continue;
      const more = `${diff}diff --git a/${path} b/${path}\n${patch.hunks}`;
      if (Buffer.byteLength(JSON.stringify(more)) <= MAX_DIFF) diff = more;
    }
    this.#write(id, "file_change", { files, ...(diff && { diff }) });
  }

  /** What ends was running first, also when the stream shows only its end: Lictory pairs the two. */
  #tool(id: string, data: Record<string, unknown> & { status: string }) {
    const { output: _, ...call } = data;
    if (data.status !== "running" && !this.#written.has(id))
      this.#write(id, "tool", { ...call, status: "running" });
    this.#write(id, "tool", data);
  }

  #step(id: string, item: TurnItem) {
    const status = settled(item.status);
    if (item.type === "command_execution") {
      this.#write(id, "command", {
        itemId: id,
        command: item.input,
        ...(ended.has(item.status) && item.output !== undefined && { output: item.output }),
        ...(item.exitCode !== undefined && { exitCode: item.exitCode }),
        status,
      });
      if (status !== "running")
        for (const [request, command] of this.#approved)
          if (item.input.trim() === command) {
            this.#approved.delete(request);
            this.#port.checkpoint();
            break;
          }
    } else if (item.type === "dynamic_tool")
      this.#tool(id, {
        itemId: id,
        name: (item.toolName ?? item.title ?? "Tool").slice(0, 400),
        input: item.input,
        ...(ended.has(item.status) && item.output !== undefined && { output: words(item.output) }),
        status,
      });
  }

  /** Asks a person. What nobody could read whole goes back to the agent, or it would wait for good. */
  #ask(id: string, open: OpenRequest, data: Record<string, unknown>): boolean {
    if (this.#port.emit("request", { requestId: id, kind: open.kind, ...data })) {
      this.#open.set(id, open);
      return true;
    }
    this.#close(open.engineId);
    this.#answered.add(open.engineId);
    this.#port.refuse(
      open.engineId,
      "Nobody was asked: this is too long for a person to check. Ask for less at a time, or write it to a file and name that.",
      open.kind === "question" ? open.all : undefined,
    );
    return false;
  }
  #permission(id: string, item: Extract<TurnItem, { type: "approval_request" }>) {
    if (ended.has(item.status) || this.#open.has(id) || !this.#waits(item.requestId)) return;
    const what =
      item.prompt?.trim() || item.title?.trim() || item.requestKind.replaceAll(/[-_]/g, " ");
    const options = (item.options?.filter((o) => decidesOnce(o.decision)) ?? usual).slice(
      0,
      MAX_OPTIONS,
    );
    const [first = what] = what.split("\n");
    const open: OpenRequest = {
      kind: "permission",
      engineId: item.requestId,
      command: item.requestKind === "command" ? what : null,
      options: new Set(options.map((o) => o.decision)),
    };
    this.#ask(id, open, {
      title: first.slice(0, 400),
      ...(item.reason && { detail: item.reason }),
      action: { kind: item.requestKind, request: what },
      options: options.map((o) => ({ id: o.decision, label: o.label.slice(0, 400) })),
    });
  }

  /** The engine asks several questions at once; a person answers them one by one. */
  #questions(id: string, item: Extract<TurnItem, { type: "user_input_request" }>) {
    if (ended.has(item.status) || !this.#waits(item.requestId)) return;
    const { questions: all, requestId: engineId } = item;
    for (const [i, question] of all.entries()) {
      const requestId = `${id}.${i + 1}`;
      if (this.#open.has(requestId)) continue;
      const more = question.options.length - MAX_OPTIONS;
      const notes = question.options
        .filter((o) => o.description && o.description !== o.label)
        .map((o) => `- ${o.label}: ${o.description}`)
        .join("\n");
      const asked = this.#ask(
        requestId,
        { kind: "question", engineId, question, all },
        {
          title: question.question.slice(0, 400),
          ...((notes || more > 0 || question.question.length > 400) && {
            detail: [
              question.question.length > 400 && question.question,
              notes,
              more > 0 &&
                `${more} more options are not shown. Write your answer if it is one of them.`,
            ]
              .filter(Boolean)
              .join("\n\n"),
          }),
          options: question.options
            .slice(0, MAX_OPTIONS)
            .map((o, n) => ({ id: String(n), label: o.label.slice(0, 400) })),
          ...(question.multiSelect && { multiple: true }),
        },
      );
      if (!asked) return;
    }
  }
}
