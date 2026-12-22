import { createHash } from "node:crypto";
import { eventLimits, type NodeEventType, type Usage } from "@lictory/shift-contracts/events";
import type {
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
const words = (value: unknown): string =>
  typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value, null, 2);

export type OpenRequest =
  | { kind: "permission"; engineId: string; options: Set<string> }
  | { kind: "question"; engineId: string; question: Question; all: Question[] };

export type TranscriptPort = {
  emit(type: NodeEventType, data: Record<string, unknown>): void;
  /** Text that still grows: hides a secret that has only arrived in part. */
  partial(text: string): string;
  /** An item with everything the stream left out. */
  item(id: string): Promise<TurnItem>;
  /** Something changed that may start or end the agent's turn. */
  changed(): void;
  workspace: string;
};

/** Reads an engine's thread and writes the job's log. The same input twice writes nothing twice. */
export class Transcript {
  readonly #port: TranscriptPort;
  readonly #runs = new Map<string, Run>();
  readonly #requests = new Map<string, RuntimeRequest["status"]>();
  readonly #usage = new Map<string, ProviderTurn>();
  readonly #background = new Map<string, number>();
  readonly #written = new Map<string, string>();
  /** When a growing text was last written, and how long to wait before the next time. */
  readonly #growing = new Map<string, { at: number; wait: number }>();
  readonly #open = new Map<string, OpenRequest>();
  /** Requests answered from the console, which knows it. */
  readonly #answered = new Set<string>();
  #fetching: Promise<unknown> = Promise.resolve();
  /** The agent's last message: a job's summary. */
  summary: string | null = null;
  #summaryAt = -1;
  lastError: string | null = null;

  constructor(port: TranscriptPort) {
    this.#port = port;
  }

  read(item: StreamItem): void {
    if (item.kind === "snapshot") this.#snapshot(item.projection);
    else if (item.kind === "event") this.#event(item.event.type, item.event.payload);
    else return;
    this.#port.changed();
  }

  #snapshot(p: Projection) {
    for (const run of p.runs) this.#runs.set(run.id, run);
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
    // A person in the workspace can answer without using the console inbox.
    for (const [id, open] of this.#open) {
      if (open.engineId !== request.id) continue;
      this.#open.delete(id);
      if (this.#answered.has(request.id)) continue;
      this.#port.emit("request_withdrawn", { requestId: id });
      // A quiet agent stays one that waits for a message.
      if (this.activeRun) this.#port.emit("status", { phase: "working" });
    }
  }

  #thread(thread: ProviderThread) {
    this.#background.set(thread.id, thread.pendingBackgroundTasks?.length ?? 0);
  }

  /** The turn that runs, waits or will start next. */
  get activeRun(): Run | null {
    return [...this.#runs.values()].find((run) => active.has(run.status)) ?? null;
  }
  get lastRun(): Run | null {
    return [...this.#runs.values()].toSorted((a, b) => b.ordinal - a.ordinal)[0] ?? null;
  }
  /** Work the agent left running that will wake it again. */
  get background(): number {
    return [...this.#background.values()].reduce((a, b) => a + b, 0);
  }
  get usage(): Usage | null {
    const total = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
    let known = false;
    for (const { turnTokenUsage: u } of this.#usage.values()) {
      if (!u || u.usageStatus === "unavailable") continue;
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
  answered(engineId: string): void {
    this.#answered.add(engineId);
  }
  #pending(engineId: string) {
    return (this.#requests.get(engineId) ?? "pending") === "pending";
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
      if (part.trim()) this.#write(itemId, type, { itemId, text: part });
    }
  }

  #path(path: string): string {
    const prefix = `${this.#port.workspace}/`;
    return (path.startsWith(prefix) ? path.slice(prefix.length) : path).slice(0, 1000);
  }

  #item(item: TurnItem) {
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
        // The engine's own preparation of the folder, shown as a command.
        if (item.id.includes("workspace-preparation")) return;
        if (!done || !item.outputOmitted) return this.#step(id, item);
        // The stream leaves long output out. Later items may overtake it; the log keeps items apart by id.
        this.#fetching = Promise.all([
          this.#fetching,
          this.#port.item(item.id).then(
            (whole) => this.#step(id, whole),
            () => this.#step(id, item),
          ),
        ]);
        return;
      case "file_search":
        return this.#write(id, "tool", {
          itemId: id,
          name: "Search files",
          input: { pattern: item.pattern ?? "" },
          ...(item.results && { output: `${item.results.length} results` }),
          status: settled(item.status),
        });
      case "web_search":
        return this.#write(id, "tool", {
          itemId: id,
          name: "Search the web",
          input: { queries: item.patterns ?? [] },
          ...(item.results && { output: words(item.results) }),
          status: settled(item.status),
        });
      case "file_change": {
        if (item.status !== "completed") return;
        const kinds = { create: "add", edit: "modify", delete: "delete", move: "rename" } as const;
        const kind = (operation: string | undefined) =>
          kinds[operation as keyof typeof kinds] ?? "modify";
        const single = item.changes?.length !== undefined && item.changes.length > 1 ? null : item;
        const files = item.changes?.length
          ? item.changes.map((c) => ({ path: c.path, kind: kind(c.operation) }))
          : [{ path: item.fileName, kind: kind(item.operation) }];
        return this.#write(id, "file_change", {
          files: files.slice(0, 500).map((f) => ({
            path: this.#path(f.path),
            kind: f.kind,
            additions: single?.additions ?? 0,
            deletions: single?.deletions ?? 0,
          })),
        });
      }
      case "subagent":
        return this.#write(id, "subagent", {
          itemId: id,
          title: (item.title || item.prompt.split("\n")[0] || "Subagent").slice(0, 400),
          harness: item.driver,
          status: item.status,
        });
      case "approval_request":
        return this.#permission(id, item);
      case "user_input_request":
        return this.#questions(id, item);
      case "system_notice":
        if (item.level === "error")
          this.#write(id, "error", { message: item.message.slice(0, 4000), retryable: false });
        return;
      case "error":
        this.lastError = item.failure.message;
        return this.#write(id, "error", {
          message: item.failure.message.slice(0, 4000),
          retryable: item.failure.retryable ?? false,
        });
    }
  }

  #step(id: string, item: TurnItem) {
    const status = settled(item.status);
    if (item.type === "command_execution")
      this.#write(id, "command", {
        itemId: id,
        command: item.input,
        ...(ended.has(item.status) && item.output !== undefined && { output: item.output }),
        ...(item.exitCode !== undefined && { exitCode: item.exitCode }),
        status,
      });
    else if (item.type === "dynamic_tool")
      this.#write(id, "tool", {
        itemId: id,
        name: (item.toolName ?? item.title ?? "Tool").slice(0, 400),
        input: item.input,
        ...(ended.has(item.status) && item.output !== undefined && { output: words(item.output) }),
        status,
      });
  }

  #permission(id: string, item: Extract<TurnItem, { type: "approval_request" }>) {
    if (ended.has(item.status) || this.#open.has(id) || !this.#pending(item.requestId)) return;
    const what =
      item.prompt?.trim() || item.title?.trim() || item.requestKind.replaceAll(/[-_]/g, " ");
    const options = (item.options ?? []).slice(0, 20);
    this.#open.set(id, {
      kind: "permission",
      engineId: item.requestId,
      options: new Set(options.map((o) => o.decision)),
    });
    const [first = what] = what.split("\n");
    this.#write(id, "request", {
      requestId: id,
      kind: "permission",
      title: first.slice(0, 400),
      ...((item.reason || first.length < what.length) && {
        detail: [item.reason, first.length < what.length && what].filter(Boolean).join("\n\n"),
      }),
      action: { kind: item.requestKind, request: what },
      options: options.map((o) => ({ id: o.decision, label: o.label.slice(0, 400) })),
    });
  }

  /** The engine asks several questions at once; a person answers them one by one. */
  #questions(id: string, item: Extract<TurnItem, { type: "user_input_request" }>) {
    if (ended.has(item.status) || !this.#pending(item.requestId)) return;
    item.questions.forEach((question, i) => {
      const requestId = `${id}.${i + 1}`;
      if (this.#open.has(requestId)) return;
      this.#open.set(requestId, {
        kind: "question",
        engineId: item.requestId,
        question,
        all: item.questions,
      });
      const notes = question.options
        .filter((o) => o.description && o.description !== o.label)
        .map((o) => `- ${o.label}: ${o.description}`)
        .join("\n");
      this.#write(requestId, "request", {
        requestId,
        kind: "question",
        title: question.question.slice(0, 400),
        ...((notes || question.question.length > 400) && {
          detail: [question.question.length > 400 && question.question, notes]
            .filter(Boolean)
            .join("\n\n"),
        }),
        options: question.options
          .slice(0, 20)
          .map((o, n) => ({ id: String(n), label: o.label.slice(0, 400) })),
      });
    });
  }
}
