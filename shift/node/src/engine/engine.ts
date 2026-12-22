import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { NodeEventType, Usage } from "@lictory/shift-contracts/events";
import type { AssignedAgent, Assignment, JobInput } from "@lictory/shift-contracts/node-protocol";
import type { Redactor } from "../redact.ts";
import type { Exit } from "../sandbox/leash.ts";
import type { Sandbox } from "../sandbox/sandbox.ts";
import { EngineClient, EngineRefused } from "./client.ts";
import { harnessSetup, type Setup } from "./harness.ts";
import { busy } from "./leftovers.ts";
import type { ShellItem, StreamItem, ThreadShell, TurnItem } from "./protocol.ts";
import { shortId, Transcript, type OpenRequest } from "./transcript.ts";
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
    .filter((line) => line.trim() && !/[█▀▄]|token|pair|Connection string/i.test(line))
    .join("\n")
    .slice(-600);
const ended = (exit: Exit, output: string) =>
  new Error(
    exit.error ??
      `The engine ended (${exit.signal ?? `exit ${exit.code}`})${exit.signal === "SIGKILL" ? ". The job may need more memory" : ""}. ${said(output)}`.trim(),
  );

/** One conversation: the job's own agent, or a subagent or helper of it. */
type Thread = { id: string; transcript: Transcript; metered: boolean };

/** One attempt's T3 Code server, driven only through its public interface. */
export class Engine {
  readonly #sandbox: Sandbox;
  readonly #redact: Redactor;
  readonly #threadId: string = randomUUID();
  readonly #projectId: string = randomUUID();
  readonly #emit: (type: NodeEventType, data: Record<string, unknown>) => void;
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
  /** Answers collected for a request that asks several questions. */
  readonly #answers = new Map<string, Record<string, unknown>>();
  /** The agent's turn ended and nothing else is about to start. */
  onIdle: (result: Result) => void = () => {};
  onWorking: () => void = () => {};
  /** The engine is gone and will not come back. */
  onLost: (error: Error) => void = () => {};

  constructor(input: {
    sandbox: Sandbox;
    emit: (type: NodeEventType, data: Record<string, unknown>) => void;
    redact: Redactor;
  }) {
    this.#sandbox = input.sandbox;
    this.#redact = input.redact;
    this.#emit = input.emit;
    this.#open(this.#threadId, null, true);
  }

  #open(id: string, shell: ThreadShell | null, metered: boolean): Thread {
    const helper = shell && this.#helpers.get(shell.providerInstanceId);
    const agent = shell && {
      id: shortId(id),
      name: (helper?.name ?? (shell.title || "Subagent")).slice(0, 80),
    };
    const transcript = new Transcript({
      emit: (type, data) => this.#emit(type, agent ? { ...data, agent } : data),
      partial: (text) => this.#redact.partial(text),
      item: async (itemId) =>
        (
          (await this.#client!.call("orchestration.getTurnItem", { threadId: id, itemId })) as {
            item: TurnItem | null;
          }
        ).item,
      helper: (instanceId) => this.#helpers.get(instanceId ?? "")?.name,
      refuse: (requestId, feedback) =>
        void this.#command(id, {
          type: "runtime-request.respond",
          commandId: randomUUID(),
          requestId,
          decision: "decline",
          feedback,
        }).catch(() => {}),
      changed: () => this.#look(),
      workspace: this.#sandbox.paths.workspace,
    });
    const thread = { id, transcript, metered };
    this.#threads.set(id, thread);
    return thread;
  }
  get #lead(): Transcript {
    return this.#threads.get(this.#threadId)!.transcript;
  }
  get #transcripts(): Transcript[] {
    return [...this.#threads.values()].map((t) => t.transcript);
  }

  get summary(): string | null {
    return this.#lead.summary;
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

  /** Starts the server and the agent's first turn. */
  async start(
    work: Assignment,
    prompt: string,
    shared: Record<string, string>,
    signal: AbortSignal,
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
    const setup = harnessSetup(
      { ...reach(work.profile), helpers: work.profile.helpers.map(reach) },
      work.environment,
    );
    this.#helpers = setup.helpers;
    this.#threads.get(this.#threadId)!.metered = work.profile.gateway !== null;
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
      throw new Error(`The engine did not issue a session. ${said(issued.stderr)}`.trim());
    this.#redact.add(this.#token);

    await this.#connect();
    const client = this.#client!;
    await client.post("/api/projects/mutate", {
      type: "project.create",
      commandId: randomUUID(),
      projectId: this.#projectId,
      title: work.job.name,
      workspaceRoot: paths.workspace,
    });
    const { instanceId, model, options } = setup.selection;
    await client.call("orchestration.launchThread", {
      commandId: randomUUID(),
      threadId: this.#threadId,
      projectId: this.#projectId,
      title: work.job.title.slice(0, 200) || work.job.name,
      modelSelection: { instanceId, model, ...(options.length && { options }) },
      runtimeMode: work.profile.runtimeMode,
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      initialMessage: {
        text: [prompt, setup.briefing].filter(Boolean).join("\n\n"),
        attachments: [],
      },
    });
    this.#follow();
  }

  async #ready(signal: AbortSignal) {
    const until = performance.now() + READY_MS;
    let exit: Exit | null = null;
    void this.#sandbox.ended.then((e) => (exit = e));
    while (performance.now() < until) {
      signal.throwIfAborted();
      if (exit) throw ended(exit, this.#sandbox.output());
      const up = await fetch(`${this.#url}/.well-known/t3/environment`, {
        signal: AbortSignal.timeout(3000),
      }).then(
        async (res) => (await res.body?.cancel(), res.ok),
        () => false,
      );
      if (up) return;
      await sleep(150);
    }
    throw new Error(
      `The engine did not start in ${READY_MS / 1000} s. ${said(this.#sandbox.output())}`,
    );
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
    this.#subscribe("orchestration.subscribeShell", {}, (item) => {
      const said = item as ShellItem;
      if (said.kind === "thread.updated") this.#meet(said.thread);
      else if (said.kind === "snapshot")
        for (const shell of [...said.snapshot.threads, ...(said.snapshot.archivedThreads ?? [])])
          this.#meet(shell);
    });
  }
  /** A subagent or helper began: its log is the job's, too. */
  #meet(shell: ThreadShell) {
    if (this.#threads.has(shell.id)) return;
    const helper = this.#helpers.get(shell.providerInstanceId);
    const metered = helper?.metered ?? this.#threads.get(this.#threadId)!.metered;
    this.#open(shell.id, shell, metered);
    this.#read(shell.id);
  }
  #read(threadId: string) {
    // Every subscription starts with the whole thread, and the transcript knows what it wrote already.
    const { transcript } = this.#threads.get(threadId)!;
    this.#subscribe("orchestration.subscribeThread", { threadId }, (item) =>
      transcript.read(item as StreamItem),
    );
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
  async message(text: string, id: string = randomUUID()): Promise<void> {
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
      creationSource: "server",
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
      thread.transcript.answered(open.engineId);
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
      const decision =
        input.optionId && open.options.has(input.optionId)
          ? input.optionId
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
    const option = input.optionId === null ? undefined : question.options[Number(input.optionId)];
    const value = input.text?.trim() || (option?.value ?? option?.label ?? "");
    const answers = this.#answers.get(engineId) ?? {};
    answers[question.id] = question.multiSelect ? [value] : value;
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
