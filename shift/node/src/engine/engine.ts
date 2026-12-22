import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { NodeEventType, Usage } from "@lictory/shift-contracts/events";
import type { Assignment, JobInput } from "@lictory/shift-contracts/node-protocol";
import type { Redactor } from "../redact.ts";
import type { Exit } from "../sandbox/leash.ts";
import type { Sandbox } from "../sandbox/sandbox.ts";
import { EngineClient, EngineRefused } from "./client.ts";
import { harnessSetup } from "./harness.ts";
import type { StreamItem, TurnItem } from "./protocol.ts";
import { Transcript } from "./transcript.ts";

type Answer = Extract<JobInput, { kind: "answer" }>;
export type Result = {
  outcome: "completed" | "failed" | "interrupted";
  error: string | null;
};

const READY_MS = 90_000;
/** An agent that stays quiet this long between turns is done, also when it left a server running. */
const SETTLE_MS = 700;
const BACKGROUND_MS = 10 * 60_000;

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

/** One attempt's T3 Code server, driven only through its public interface. */
export class Engine {
  readonly #sandbox: Sandbox;
  readonly #redact: Redactor;
  readonly #threadId: string = randomUUID();
  readonly #projectId: string = randomUUID();
  readonly #transcript: Transcript;
  #client: EngineClient | null = null;
  #token = "";
  #url = "";
  #stopped = false;
  #idle = false;
  #idleSince = 0;
  /** A message was sent to a quiet agent: its turn is coming although no run shows it yet. */
  #expecting: { after: number; until: number } | null = null;
  #timer: NodeJS.Timeout | null = null;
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
    this.#transcript = new Transcript({
      emit: input.emit,
      partial: (text) => input.redact.partial(text),
      item: async (itemId) =>
        (
          (await this.#client!.call("orchestration.getTurnItem", {
            threadId: this.#threadId,
            itemId,
          })) as { item: TurnItem | null }
        ).item,
      changed: () => this.#look(),
      workspace: input.sandbox.paths.workspace,
    });
  }

  get summary(): string | null {
    return this.#transcript.summary;
  }
  get usage(): Usage | null {
    return this.#transcript.usage;
  }
  written(): Promise<void> {
    return this.#transcript.written();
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
    const { gateway } = work.profile;
    const setup = harnessSetup({
      ...work.profile,
      gateway: gateway && { ...gateway, baseUrl: this.#sandbox.hubUrl(gateway.baseUrl) },
    });
    this.#redact.add(work.profile.gateway?.key, ...Object.values(work.profile.environment));
    await this.#write(`${paths.data}/userdata/settings.json`, JSON.stringify(setup.settings));
    for (const file of setup.files) await this.#write(`${paths.home}/${file.path}`, file.text);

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
        ...setup.environment,
        T3CODE_TELEMETRY_ENABLED: "false",
        DO_NOT_TRACK: "1",
        NO_UPDATE_NOTIFIER: "1",
      },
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
      initialMessage: { text: prompt, attachments: [] },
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
    // Every subscription starts with the whole thread, and the transcript knows what it wrote already.
    this.#client!.call("orchestration.subscribeThread", { threadId: this.#threadId }, (item) =>
      this.#transcript.read(item as StreamItem),
    ).catch((error: Error) => {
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

  /** Looks whether the turn ended. The engine starts a queued turn a moment after the one before. */
  #look() {
    const { activeRun, lastRun, background } = this.#transcript;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    if (this.#expecting && lastRun && lastRun.ordinal > this.#expecting.after)
      this.#expecting = null;
    if (activeRun || !lastRun) {
      this.#idleSince = 0;
      if (this.#idle && activeRun) {
        this.#idle = false;
        this.onWorking();
      }
      return;
    }
    if (this.#idle) return;
    this.#idleSince ||= performance.now();
    // An interrupted agent's leftovers wake nobody up.
    const waits = background && lastRun.status === "completed" ? BACKGROUND_MS : SETTLE_MS;
    const until = Math.max(this.#idleSince + waits, this.#expecting?.until ?? 0);
    this.#timer = setTimeout(() => void this.#settle(), Math.max(0, until - performance.now()));
  }
  async #settle() {
    await this.#transcript.written();
    const { activeRun, lastRun } = this.#transcript;
    if (activeRun || !lastRun || this.#stopped || this.#idle) return;
    this.#idle = true;
    const { status } = lastRun;
    this.onIdle(
      status === "completed"
        ? { outcome: "completed", error: null }
        : status === "failed"
          ? { outcome: "failed", error: this.#transcript.lastError ?? "The agent's turn failed." }
          : { outcome: "interrupted", error: null },
    );
  }

  #command(command: Record<string, unknown>) {
    return this.#retry(() =>
      this.#client!.call("orchestration.dispatchCommand", { threadId: this.#threadId, ...command }),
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
  async message(text: string): Promise<void> {
    const { activeRun, lastRun } = this.#transcript;
    if (!activeRun)
      this.#expecting = { after: lastRun?.ordinal ?? 0, until: performance.now() + 15_000 };
    await this.#command({
      type: "message.dispatch",
      commandId: randomUUID(),
      messageId: randomUUID(),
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

  async interrupt(): Promise<void> {
    const run = this.#transcript.activeRun;
    if (run) await this.#command({ type: "run.interrupt", commandId: randomUUID(), runId: run.id });
  }

  async answer(input: Answer): Promise<void> {
    const open = this.#transcript.request(input.requestId);
    // Answered elsewhere, or the turn it belonged to is over.
    if (!open) return;
    const respond = (body: Record<string, unknown>) => {
      this.#transcript.answered(open.engineId);
      return this.#command({
        type: "runtime-request.respond",
        commandId: randomUUID(),
        requestId: open.engineId,
        ...body,
      });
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
