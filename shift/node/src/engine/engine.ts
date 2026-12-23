import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { serviceVariables } from "@lictory/shift-contracts/environment";
import type { NodeEventType, Usage } from "@lictory/shift-contracts/events";
import type { AssignedAgent, Assignment, JobInput } from "@lictory/shift-contracts/node-protocol";
import type { Redactor } from "../redact.ts";
import type { Exit } from "../sandbox/leash.ts";
import type { Sandbox } from "../sandbox/sandbox.ts";
import { EngineClient, EngineRefused } from "./client.ts";
import { harnessSetup, type Setup } from "./harness.ts";
import { busy } from "./leftovers.ts";
import { packSession, unpackSession, type About } from "./session.ts";
import type { ShellItem, StreamItem, ThreadShell, TurnItem } from "./protocol.ts";
import {
  answerTo,
  shortId,
  Transcript,
  type OpenRequest,
  type TranscriptPort,
} from "./transcript.ts";
import { preload } from "./upstream.ts";

type Answer = Extract<JobInput, { kind: "answer" }>;
export type Result = {
  outcome: "completed" | "failed" | "interrupted";
  error: string | null;
};

const READY_MS = 90_000;
/** An agent that stays quiet this long between turns is done. */
const SETTLE_MS = 700;
/** How often to look at commands the agent left running, and how long they may keep the job at most. */
const LEFTOVERS_MS = 10_000;
const MAX_LEFTOVERS_MS = 30 * 60_000;

/** The end of the engine's log. Its start prints a pairing code, large and secret, that helps nobody here. */
const said = (output: string) =>
  output
    .split("\n")
    .filter(
      (line) =>
        line.trim() &&
        !/[█▀▄]|token|pair|Connection string|sudo |docker exec|password|secret|authorization/i.test(
          line,
        ),
    )
    .join("\n")
    .slice(-600);
export class EngineKilled extends Error {}
const ended = (exit: Exit, output: string) => {
  const cause = new Error(
    said([exit.error, exit.signal ?? `Exit ${exit.code}`, output].join("\n")),
  );
  return exit.signal === "SIGKILL" || exit.code === 137
    ? new EngineKilled("The agent was killed.", { cause })
    : new Error("The agent stopped unexpectedly.", { cause });
};

/** Agents' conversations from an earlier attempt, and what to say to go on with them. */
export type Kept = { archive: Buffer; prompt: string };
/** A turn that ends in failure this soon after them did not get far with them. */
const RESUMED_MS = 120_000;
/** The same for every attempt of a job, so its conversations can go on. */
const stable = (kind: string, jobId: string) => {
  const hex = createHash("sha256").update(`shift/${kind}/${jobId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/** One conversation: the job's own agent, or a subagent or helper of it. */
type Thread = { id: string; transcript: Transcript; metered: boolean };

/** One attempt's T3 Code server, driven only through its public interface. */
export class Engine {
  readonly #sandbox: Sandbox;
  readonly #redact: Redactor;
  #threadId = "";
  readonly emit: (type: NodeEventType, data: Record<string, unknown>) => boolean;
  /** Every conversation of the job. An engine serves one job, so all of its threads are the job's. */
  readonly #threads = new Map<string, Thread>();
  #helpers: Setup["helpers"] = new Map();
  #client: EngineClient | null = null;
  #token = "";
  #url = "";
  #stopped = false;
  #idle = false;
  /** A person interrupted it. What it left running wakes nobody up. */
  #cut = false;
  #idleSince = 0;
  /** A message was sent to a quiet agent: its turn is coming although no run shows it yet. */
  #expecting: { after: number; until: number } | null = null;
  #timer: NodeJS.Timeout | null = null;
  /** Commands the agent left running: since when the job waits for them, and what they did so far. */
  #leftovers: { since: number; watch: ReturnType<typeof busy> } | null = null;
  /** What the kept conversations belong to. Null until there are any. */
  #about: About | null = null;
  /** Something happened since they were last read. */
  #news = false;
  /** Starts over without the kept conversations. Null: they were not needed, or it did. */
  #afresh: { until: number; start: () => Promise<void> } | null = null;
  #resuming = false;
  /** The earlier conversation that was of no use. */
  #left: string | null = null;
  /** Every thread of an earlier attempt is known. */
  #known = false;
  /** Answers collected for a request that asks several questions. */
  readonly #answers = new Map<string, Record<string, unknown>>();
  /** The agent's turn ended and nothing else is about to start. */
  onIdle: (result: Result) => void = () => {};
  onWorking: () => void = () => {};
  onCheckpoint: () => void = () => {};
  /** The engine is gone and will not come back. */
  onLost: (error: Error) => void = () => {};

  constructor(input: {
    sandbox: Sandbox;
    emit: (type: NodeEventType, data: Record<string, unknown>) => boolean;
    redact: Redactor;
  }) {
    this.#sandbox = input.sandbox;
    this.#redact = input.redact;
    this.emit = input.emit;
  }

  #open(id: string, shell: ThreadShell | null, metered: boolean, past = false): Thread {
    const helper = shell && this.#helpers.get(shell.providerInstanceId);
    const agent = shell && {
      id: shortId(id),
      name: (helper?.name ?? (shell.title || "Subagent")).slice(0, 80),
    };
    const port: TranscriptPort = {
      emit: (type, data) => {
        // It is at work: going on where it is beats starting over.
        if (type !== "error") this.#afresh = null;
        return this.emit(type, agent ? { ...data, agent } : data);
      },
      partial: (text) => this.#redact.partial(text),
      item: async (itemId) =>
        (
          (await this.#client!.call("orchestration.getTurnItem", { threadId: id, itemId })) as {
            item: TurnItem | null;
          }
        ).item,
      helper: (instanceId) => this.#helpers.get(instanceId ?? "")?.name,
      refuse: (requestId, why, questions) => {
        const respond = (body: Record<string, unknown>) =>
          this.#command(id, {
            type: "runtime-request.respond",
            commandId: randomUUID(),
            requestId,
            ...body,
          });
        // Not every agent hears a reason with a no, and to a question the reason is the answer.
        void (
          questions
            ? respond({
                answers: Object.fromEntries(
                  questions.map((q) => [q.id, q.multiSelect ? [why] : why]),
                ),
              })
            : respond({ decision: "decline", feedback: why }).catch(() =>
                respond({ decision: "decline" }),
              )
        ).catch(() => {});
      },
      checkpoint: () => this.onCheckpoint(),
      changed: () => {
        this.#news = true;
        this.#look();
      },
      workspace: this.#sandbox.paths.workspace,
    };
    const thread = { id, transcript: new Transcript(port, past), metered };
    this.#threads.set(id, thread);
    return thread;
  }
  get #lead(): Transcript {
    return this.#threads.get(this.#threadId)!.transcript;
  }
  /** Before it starts there is none. */
  get #first(): Thread | undefined {
    return this.#threads.get(this.#threadId);
  }
  get #transcripts(): Transcript[] {
    return [...this.#threads.values()].map((t) => t.transcript);
  }

  get summary(): string | null {
    return this.#first?.transcript.summary ?? null;
  }
  /** What the agents say they used, without those whose calls the hub's gateway counts. */
  get usage(): Usage | null {
    let total: Usage | null = null;
    for (const { transcript, metered } of this.#threads.values()) {
      const used = metered ? null : transcript.usage;
      if (!used) continue;
      total ??= { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
      total.inputTokens += used.inputTokens;
      total.cachedInputTokens += used.cachedInputTokens;
      total.outputTokens += used.outputTokens;
    }
    return total;
  }
  async written(): Promise<void> {
    await Promise.all(this.#transcripts.map((t) => t.written()));
  }

  // For the live workspace tunnel: where this engine listens, and how a person's browser signs in to it.
  get address(): string {
    return this.#url;
  }
  /** A one-time pairing credential for this engine alone. It dies with the attempt. */
  async pair(ttlSeconds: number): Promise<unknown> {
    const { paths, engine } = this.#sandbox;
    const result = await this.#sandbox.run(
      [
        ...engine,
        "auth",
        "pairing",
        "create",
        "--base-dir",
        paths.data,
        "--ttl",
        `${ttlSeconds}s`,
        "--json",
      ],
      { cwd: paths.home, timeoutMs: 30_000 },
    );
    if (result.code !== 0) throw new Error("The engine did not create a pairing link.");
    return JSON.parse(result.stdout);
  }

  async #write(path: string, text: string) {
    const { paths } = this.#sandbox;
    const { code, stderr } = await this.#sandbox.run(
      ["sh", "-c", 'umask 077 && mkdir -p "$(dirname "$1")" && cat > "$1"', "sh", path],
      { stdin: text, cwd: paths.root, timeoutMs: 30_000 },
    );
    if (code !== 0) throw new Error(`Cannot write ${path}: ${stderr.trim()}`);
  }

  /**
   * Starts the server and the agent's first turn. With `kept` the agents go on in their earlier
   * conversations; without, or when those are of no use here, `prompt` tells them everything.
   */
  async start(
    work: Assignment,
    prompt: string,
    shared: Record<string, string>,
    signal: AbortSignal,
    kept: Kept | null = null,
  ) {
    const { paths, engine } = this.#sandbox;
    const reach = <A extends AssignedAgent>(agent: A): A => ({
      ...agent,
      gateway: agent.gateway && {
        ...agent.gateway,
        baseUrl: this.#sandbox.hubUrl(agent.gateway.baseUrl),
      },
    });
    const agents = [work.profile, ...work.profile.helpers];
    for (const { gateway, environment } of agents)
      this.#redact.add(gateway?.key, ...Object.values(environment));
    const ofHub = (url: string) => URL.parse(url)?.origin === URL.parse(work.job.url)?.origin;
    const setup = harnessSetup(
      { ...reach(work.profile), helpers: work.profile.helpers.map(reach) },
      {
        ...work.environment,
        mcpServers: Object.fromEntries(
          Object.entries(work.environment.mcpServers).map(([name, server]) => [
            name,
            "url" in server && ofHub(server.url)
              ? { ...server, url: this.#sandbox.hubUrl(server.url) }
              : server,
          ]),
        ),
      },
    );
    this.#helpers = setup.helpers;
    this.#threadId = stable("thread", work.job.id);
    const projectId = stable("project", work.job.id);
    const about = { harness: work.profile.harness, job: this.#threadId, thread: this.#threadId };
    const resumed = kept !== null && (await unpackSession(this.#sandbox, about, kept.archive));
    if (resumed) this.#threadId = about.thread = resumed;
    await this.#write(`${paths.data}/userdata/settings.json`, JSON.stringify(setup.settings));
    for (const file of setup.files) await this.#write(`${paths.home}/${file.path}`, file.text);
    const changes = `${paths.data}/shift.mjs`;
    await this.#write(changes, preload());

    this.#url = await this.#sandbox.start(
      (port, host) => [
        "serve",
        "--host",
        host,
        "--port",
        String(port),
        "--base-dir",
        paths.data,
        "--no-browser",
        paths.workspace,
      ],
      {
        ...shared,
        ...serviceVariables(work.environment.services),
        ...Object.fromEntries(
          work.environment.secrets.filter((s) => s.scope === "agent").map((s) => [s.name, s.value]),
        ),
        T3CODE_TELEMETRY_ENABLED: "false",
        DO_NOT_TRACK: "1",
        NO_UPDATE_NOTIFIER: "1",
      },
      changes,
    );
    void this.#sandbox.ended.then((exit) => {
      if (!this.#stopped) this.onLost(ended(exit, this.#sandbox.output()));
    });
    await this.#ready(signal);

    try {
      const issued = await this.#sandbox.run(
        [
          ...engine,
          "auth",
          "session",
          "issue",
          "--base-dir",
          paths.data,
          "--token-only",
          "--label",
          "Lictory Shift",
        ],
        { cwd: paths.home, timeoutMs: 60_000, signal },
      );
      this.#token = issued.stdout.trim();
      if (issued.code !== 0 || !this.#token)
        throw new Error("The engine could not start a session.", {
          cause: new Error(said(issued.stderr)),
        });
    } catch (error) {
      // Docker exec can fail just before the container's exit reaches its watcher.
      const exit = await Promise.race([this.#sandbox.ended, sleep(1000, null, { ref: false })]);
      if (exit) throw ended(exit, this.#sandbox.output());
      throw error;
    }
    this.#redact.add(this.#token);

    await this.#connect();
    const client = this.#client!;
    const project = {
      commandId: randomUUID(),
      projectId,
      title: work.job.name,
      workspaceRoot: paths.workspace,
    };
    const { instanceId, model, options } = setup.selection;
    const modelSelection = { instanceId, model, ...(options.length && { options }) };
    const metered = work.profile.gateway !== null;
    const launch = async () => {
      this.#open(this.#threadId, null, metered);
      await client.call("orchestration.launchThread", {
        commandId: randomUUID(),
        threadId: this.#threadId,
        projectId,
        title: work.job.title.slice(0, 200) || work.job.name,
        modelSelection,
        runtimeMode: work.profile.runtimeMode,
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: {
          text: [prompt, setup.briefing].filter(Boolean).join("\n\n"),
          attachments: [],
        },
      });
      this.#read(this.#threadId);
    };
    const lost = () =>
      this.emit("error", {
        message: "The earlier conversation did not open. The agent starts from this log.",
      });
    if (!resumed) {
      if (kept) lost();
      await client.post("/api/projects/mutate", { type: "project.create", ...project });
      await launch();
      this.#watch();
      this.#about = about;
      return;
    }
    const afresh = async () => {
      lost();
      this.#left = this.#threadId;
      this.#threads.delete(this.#threadId);
      this.#threadId = randomUUID();
      this.#about = { ...about, thread: this.#threadId };
      await launch();
    };
    this.#resuming = true;
    this.#open(this.#threadId, null, metered, true);
    this.#follow();
    try {
      await client.post("/api/projects/mutate", { type: "project.update", ...project });
      await this.#command(this.#threadId, {
        type: "thread.runtime-mode.set",
        commandId: randomUUID(),
        runtimeMode: work.profile.runtimeMode,
      });
      for (const until = performance.now() + 30_000; !this.#known || !this.#lead.ready;) {
        signal.throwIfAborted();
        if (performance.now() > until) throw new Error("The earlier conversation did not open.");
        await sleep(50);
      }
      // That there is a turn says nothing: the engine is still taking stock of those that never began.
      if (!this.#lead.begun) throw new Error("The agent never heard of the job.");
      this.#resuming = false;
      this.#afresh = { until: performance.now() + RESUMED_MS, start: afresh };
      await this.message(
        [kept!.prompt, setup.briefing].filter(Boolean).join("\n\n"),
        `shift:${work.attemptId}:start`,
        { modelSelection },
      );
      this.#about = about;
    } catch {
      signal.throwIfAborted();
      this.#resuming = false;
      this.#afresh = null;
      await afresh();
    }
  }

  /**
   * The agents' conversations as they are now, for a later attempt to go on with. Null: nothing is new.
   * Empty: they are too large, and what was kept before them is out of date.
   * `hurry` aborts when there is no more time for them: the files come after.
   */
  async sessions(hurry?: AbortSignal): Promise<Buffer | null> {
    if (!this.#about || !this.#news) return null;
    this.#news = false;
    try {
      return (await packSession(this.#sandbox, this.#about, hurry)) ?? Buffer.alloc(0);
    } catch (error) {
      this.#news = true;
      throw error;
    }
  }

  /** Probe the engine itself. A tool or model can be quiet for a long time. */
  async alive(patience = 3000) {
    return fetch(`${this.#url}/.well-known/t3/environment`, {
      signal: AbortSignal.timeout(patience),
    }).then(
      async (res) => {
        void res.body?.cancel().catch(() => {});
        return res.ok;
      },
      () => false,
    );
  }

  /** Which conversations it keeps. */
  get about(): About | null {
    return this.#about;
  }
  /** Reads the conversations of a killed run. No agent starts. */
  takeUp(about: About | null): void {
    this.#about = about;
    this.#news = true;
  }

  /** What `sessions` gave was not kept: it gives them again. */
  unkept(): void {
    this.#news = true;
  }

  async #ready(signal: AbortSignal) {
    const until = performance.now() + READY_MS;
    let exit: Exit | null = null;
    void this.#sandbox.ended.then((e) => (exit = e));
    while (performance.now() < until) {
      signal.throwIfAborted();
      if (exit) throw ended(exit, this.#sandbox.output());
      if (await this.alive()) return;
      await sleep(150);
    }
    throw new Error(`The agent did not start in ${READY_MS / 1000} s.`, {
      cause: new Error(said(this.#sandbox.output())),
    });
  }

  async #connect() {
    const client = new EngineClient(this.#url, this.#token);
    await client.connect();
    client.onClose = (broken) => {
      if (!broken) void this.#reconnect();
      else if (!this.#stopped) this.onLost(broken);
    };
    this.#client = client;
  }
  #follow() {
    for (const { id } of this.#threads.values()) this.#read(id);
    this.#watch();
  }
  #watch() {
    this.#subscribe("orchestration.subscribeShell", {}, (item) => {
      const said = item as ShellItem;
      if (said.kind === "thread.updated") this.#meet(said.thread);
      else if (said.kind === "snapshot")
        for (const shell of [...said.snapshot.threads, ...(said.snapshot.archivedThreads ?? [])])
          this.#meet(shell, this.#resuming && !this.#known);
      if (said.kind === "snapshot") this.#known = true;
    });
  }
  /** A subagent or helper began: its log is the job's, too. */
  #meet(shell: ThreadShell, past = false) {
    if (this.#threads.has(shell.id) || shell.id === this.#left) return;
    const helper = this.#helpers.get(shell.providerInstanceId);
    const metered = helper?.metered ?? this.#first?.metered ?? true;
    this.#open(shell.id, shell, metered, past);
    this.#read(shell.id);
  }
  #read(threadId: string) {
    // Every subscription starts with the whole thread, and the transcript knows what it wrote already.
    const { transcript } = this.#threads.get(threadId)!;
    this.#subscribe("orchestration.subscribeThread", { threadId }, (item) => {
      if (this.#threads.has(threadId)) transcript.read(item as StreamItem);
    });
  }
  #subscribe(tag: string, input: object, read: (item: unknown) => void) {
    this.#client!.call(tag, input, read).catch((error: Error) => {
      // A lost connection is taken up again by `onClose`.
      if (!this.#stopped && error instanceof EngineRefused) this.onLost(error);
    });
  }
  async #reconnect() {
    for (let tries = 0; tries < 20 && !this.#stopped; tries++) {
      try {
        await this.#connect();
        return this.#follow();
      } catch {
        await sleep(Math.min(3000, 200 * 2 ** tries));
      }
    }
    if (!this.#stopped) this.onLost(new Error("The connection to the engine was lost."));
  }

  /** The turn of any of the job's agents. */
  get #active(): boolean {
    return this.#transcripts.some((t) => t.activeRun !== null);
  }
  /** Looks whether the job's turn ended. The engine starts a queued turn a moment after the one before. */
  #look() {
    if (!this.#first || this.#resuming) return;
    const { lastRun } = this.#lead;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    if (this.#stopped) return;
    if (this.#expecting && lastRun && lastRun.ordinal > this.#expecting.after)
      this.#expecting = null;
    if (this.#active || !lastRun) {
      this.#idleSince = 0;
      this.#leftovers = null;
      if (this.#idle && this.#active) {
        this.#idle = false;
        this.onWorking();
      }
      return;
    }
    if (this.#idle) return;
    this.#idleSince ||= performance.now();
    const until = Math.max(this.#idleSince + SETTLE_MS, this.#expecting?.until ?? 0);
    this.#timer = setTimeout(() => void this.#settle(), Math.max(0, until - performance.now()));
  }
  async #settle() {
    await this.written();
    const { lastRun, lastError } = this.#lead;
    if (this.#active || !lastRun || this.#stopped || this.#idle) return;
    // An interrupted agent's leftovers wake nobody up.
    if (lastRun.status === "completed" && !this.#cut && (await this.#leftRunning())) {
      if (this.#timer) clearTimeout(this.#timer);
      this.#timer = setTimeout(() => void this.#settle(), LEFTOVERS_MS);
      return;
    }
    if (this.#active || this.#stopped || this.#idle) return;
    const afresh = this.#afresh;
    this.#afresh = null;
    if (lastRun.status === "failed" && !this.#cut && afresh && performance.now() < afresh.until)
      return void (await afresh.start().catch((error) => this.onLost(error as Error)));
    this.#idle = true;
    this.#leftovers = null;
    const { status } = lastRun;
    this.onIdle(
      status === "completed"
        ? { outcome: "completed", error: null }
        : status === "failed"
          ? { outcome: "failed", error: lastError ?? "The agent's turn failed." }
          : { outcome: "interrupted", error: null },
    );
  }
  /**
   * Whether something is still at work that will wake the agent. T3 Code's own rule: subagents, and
   * whatever the agent said it waits for. It cannot tell a test suite from a development server when
   * the agent said nothing, so then what they do decides.
   */
  async #leftRunning(): Promise<boolean> {
    const tasks = this.#transcripts.flatMap((t) => t.background);
    if (!tasks.length) return false;
    if (tasks.some((t) => t.awaited || t.kind === "subagent" || t.kind === "background_task"))
      return true;
    const left = (this.#leftovers ??= { since: performance.now(), watch: busy(this.#sandbox) });
    if (performance.now() - left.since > MAX_LEFTOVERS_MS) return false;
    return left.watch(tasks.every((t) => t.kind === "monitor"));
  }

  #command(threadId: string, command: Record<string, unknown>) {
    return this.#retry(() =>
      this.#client!.call("orchestration.dispatchCommand", { threadId, ...command }),
    );
  }
  /** Command ids make a repeat harmless, so only the engine's own refusal is final. */
  async #retry<T>(call: () => Promise<T>): Promise<T> {
    for (let tries = 0; ; tries++) {
      try {
        return await call();
      } catch (error) {
        if (error instanceof EngineRefused || this.#stopped || tries >= 8) throw error;
        await sleep(300 * (tries + 1));
      }
    }
  }

  /** Reaches a working agent in its turn when the harness can, and starts the next turn otherwise. */
  async message(text: string, id: string = randomUUID(), more: object = {}): Promise<void> {
    this.#cut = false;
    const { activeRun, lastRun } = this.#lead;
    if (!activeRun)
      this.#expecting = { after: lastRun?.ordinal ?? 0, until: performance.now() + 15_000 };
    await this.#command(this.#threadId, {
      type: "message.dispatch",
      commandId: id,
      messageId: `${id}:message`,
      text,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      deliveryIntent: "auto",
      createdBy: "user",
      // Only what comes from a client lets go of messages the engine held back.
      creationSource: "web",
      ...more,
    });
    if (this.#idle) {
      this.#idle = false;
      this.#idleSince = 0;
      this.onWorking();
    }
    this.#look();
  }

  /** Ends the turn that runs. True when nothing is left to interrupt. */
  async interrupt(): Promise<boolean> {
    this.#cut = true;
    await Promise.all(
      [...this.#threads.values()].map(async ({ id, transcript }) => {
        const run = transcript.activeRun;
        if (run)
          await this.#command(id, {
            type: "run.interrupt",
            commandId: randomUUID(),
            runId: run.id,
          });
      }),
    );
    this.#look();
    return this.#idle;
  }

  async answer(input: Answer, id: string = randomUUID()): Promise<void> {
    let asked: { thread: Thread; open: OpenRequest } | null = null;
    for (const thread of this.#threads.values()) {
      const open = thread.transcript.request(input.requestId);
      if (open) asked = { thread, open };
    }
    // Answered elsewhere, or the turn it belonged to is over.
    if (!asked) return;
    const { thread, open } = asked;
    const respond = async (body: Record<string, unknown>) => {
      thread.transcript.answered(open.engineId, input.decision === "approve");
      try {
        await this.#command(thread.id, {
          type: "runtime-request.respond",
          commandId: id,
          requestId: open.engineId,
          ...body,
        });
      } catch (error) {
        thread.transcript.unanswered(open.engineId);
        throw error;
      }
    };
    if (open.kind === "permission") {
      const [chosen] = input.optionIds;
      const decision =
        chosen && open.options.has(chosen)
          ? chosen
          : input.decision === "deny"
            ? "decline"
            : "accept";
      // Never more than the person said, whatever the option is called.
      const denied = decision === "decline" || decision === "cancel";
      await respond({
        decision: input.decision === "deny" && !denied ? "decline" : decision,
        ...(input.text?.trim() && { feedback: input.text }),
      });
      return;
    }
    const { question, all, engineId } = open;
    const answers = this.#answers.get(engineId) ?? {};
    answers[question.id] = answerTo(question, input);
    this.#answers.set(engineId, answers);
    if (all.some((q) => !Object.hasOwn(answers, q.id))) return;
    await respond({ answers });
    this.#answers.delete(engineId);
  }

  /** Ends the agent. What it wrote stays in the sandbox. */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#client?.close();
    await this.#sandbox.stop();
  }
}
