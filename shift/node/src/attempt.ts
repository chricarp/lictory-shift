import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Cause } from "@lictory/shift-contracts/causes";
import { storable } from "@lictory/shift-contracts/events";
import type { Assignment, JobInput } from "@lictory/shift-contracts/node-protocol";
import { REGISTRIES } from "@lictory/shift-contracts/network";
import type { Config } from "./config.ts";
import { Egress } from "./egress.ts";
import { Engine, type Result } from "./engine/engine.ts";
import { authorization, HostError, type GitCredential, type Mirrors } from "./git.ts";
import { isHubError, type AttemptHub } from "./hub.ts";
import type { Lease } from "./lease.ts";
import { info, reason, secrets, warn } from "./log.ts";
import { pick } from "./environment.ts";
import { Outbox } from "./outbox.ts";
import { redactor } from "./redact.ts";
import type { Sandbox, SandboxHost } from "./sandbox/sandbox.ts";
import { few, JobError, Workspace, type Outcome } from "./workspace.ts";

/** How an attempt ends. `release` puts the job back in the queue: the cause is this machine, not the job. */
type Verdict =
  | { kind: "completed" }
  | { kind: "failed"; error: string; cause?: Cause }
  /** `done`: the agent was, and only publishing is left. */
  | { kind: "release"; reason: string; cause?: Cause; done?: true };

/** An agent's first work is saved this soon. After that the interval decides. */
const FIRST_CHECKPOINT_SECONDS = 15;

export type AttemptInput = {
  assignment: Assignment;
  hub: AttemptHub;
  lease: Lease;
  config: Config;
  host: SandboxHost;
  mirrors: Mirrors;
};

/** One claimed job, from the empty sandbox to the pushed branch. */
export class Attempt {
  readonly id: string;
  readonly leaseToken: string;
  readonly lease: Lease;
  readonly startedAt = Date.now();
  readonly #in: AttemptInput;
  readonly #outbox: Outbox;
  readonly #redact = redactor();
  readonly #verdict = Promise.withResolvers<Verdict>();
  /** Aborts what prepares the job when it is over before the agent runs. */
  readonly #over = new AbortController();
  readonly workspaceSignal = this.#over.signal;
  /** Kept as a promise: the attempt may be over before its sandbox is there. */
  #sandbox: Promise<Sandbox> | null = null;
  #workspace: Workspace | null = null;
  #startSha: string | null = null;
  #engine: Engine | null = null;
  #egress: Egress | null = null;
  #saving: Promise<boolean> = Promise.resolve(false);
  /** Some of its work is safe. */
  #saved = false;
  /** People know that its newest work is not. */
  #unsaved = false;
  /** The agent finished a job that ends by itself: one more look for messages, then publish. */
  #closing = false;
  #wake: () => void = () => {};
  #problem: string | null = null;
  #worked = false;
  #unfit = false;
  #clean = true;
  /** What makes the redactors forget this attempt's secrets, its git credentials apart. */
  readonly #forget: (() => void)[] = [];
  readonly #credentials: (() => void)[] = [];

  constructor(input: AttemptInput) {
    this.#in = input;
    const { attemptId, leaseToken, profile } = input.assignment;
    this.id = attemptId;
    this.leaseToken = leaseToken;
    this.lease = input.lease;
    const known = [leaseToken, profile.gateway?.key, ...Object.values(profile.environment)];
    this.#redact.add(...known);
    this.#forget.push(secrets.add(...known));
    this.#outbox = new Outbox(
      (body) => input.hub.events(body),
      this.#redact,
      (error) => this.#end(this.#failure(error)),
    );
  }

  /** The engine, while it runs: `address` and `pair()` are what a live workspace needs. */
  get engine(): Engine | null {
    return this.#engine;
  }
  /** What went wrong on this machine, for the fleet page. */
  get problem(): string | null {
    return this.#problem;
  }

  /** Whether the agent ran here at all. */
  get worked(): boolean {
    return this.#worked;
  }
  /** It ended where only the machine is to blame, not the job's repository or its setup. */
  get unfit(): boolean {
    return this.#unfit && this.#problem !== null;
  }
  /** False: something of its sandbox may still be here. */
  get clean(): boolean {
    return this.#clean;
  }
  /** Kilobytes of disk its files take. What cannot be counted counts as more than all else. */
  async diskUse(): Promise<number> {
    const sandbox = await this.#sandbox?.catch(() => null);
    if (!sandbox) return 0;
    const { paths } = sandbox;
    const counted = await sandbox
      .run(["du", "-sk", paths.root], { cwd: paths.root, timeoutMs: 30_000 })
      .catch(() => null);
    // Files that vanish meanwhile are no reason to suspect anyone.
    if (!counted || counted.code === 124 || /permission denied/i.test(counted.stderr))
      return Number.MAX_VALUE;
    return Number.parseInt(counted.stdout) || 0;
  }

  /** Gives the job back after saving its work. */
  release(why: string, planned = false): void {
    this.#end({ kind: "release", reason: why, ...(planned && { cause: "node" as const }) });
  }
  #end(verdict: Verdict) {
    this.#verdict.resolve(verdict);
    this.#over.abort(new Error("The attempt ended."));
    this.#wake();
  }
  #failure(error: unknown): Verdict {
    const said = this.#redact.text(reason(error));
    if (error instanceof JobError)
      return { kind: "failed", error: said, cause: this.#engine ? "agent" : "setup" };
    if (isHubError(error, "lease_lost")) this.lease.lose(said);
    if (this.lease.signal.aborted) return { kind: "release", reason: said };
    if (error instanceof HostError) return { kind: "release", reason: said, cause: "host" };
    this.#problem = said;
    return { kind: "release", reason: said };
  }

  /** Never rejects. When it resolves nothing of the attempt runs here any more. */
  async run(): Promise<void> {
    const { assignment, mirrors, lease } = this.#in;
    const at = { attempt: this.id, job: assignment.job.name };
    info("Started", { ...at, generation: assignment.generation });
    const deadline = setTimeout(
      () =>
        this.#end({
          kind: "failed",
          error: "The job reached its time limit.",
          cause: "time_limit",
        }),
      // Longer waits overflow the timer.
      Math.min(2 ** 31 - 1, assignment.maxSeconds * 1000),
    );
    let every: NodeJS.Timeout | undefined;
    const saveLater = () => {
      const seconds = this.#in.config.SHIFT_NODE_CHECKPOINT_SECONDS;
      const wait = this.#saved ? seconds : Math.min(seconds, FIRST_CHECKPOINT_SECONDS);
      every = setTimeout(
        () => void this.#save().then(() => this.#over.signal.aborted || saveLater()),
        wait * 1000,
      );
    };
    saveLater();
    const fenced = () => this.#end({ kind: "release", reason: "Lost." });
    if (lease.signal.aborted) fenced();
    lease.signal.addEventListener("abort", fenced, { once: true });
    try {
      await mirrors.use(
        assignment.repository.key ?? assignment.repository.cloneUrl,
        async (mirror) => {
          this.#work(mirror).catch((error) => this.#end(this.#failure(error)));
          let verdict = await this.#verdict.promise;
          clearTimeout(every);
          // Stopping would cut off a checkpoint on its way. A lost lease already did.
          await this.#saving;
          await this.#engine?.stop().catch(() => {});
          if (!lease.signal.aborted)
            try {
              verdict = await this.#conclude(verdict);
            } catch (error) {
              this.#failure(error);
              if (!lease.signal.aborted)
                warn("Could not end cleanly", { ...at, error: reason(error) });
            }
          info(lease.signal.aborted ? "Stopped, lease lost" : "Ended", { ...at, ...verdict });
          const sandbox = await this.#sandbox?.catch(() => null);
          this.#egress?.close();
          await sandbox?.destroy().then(
            () => (this.#clean = true),
            (error) => {
              this.#problem = reason(error);
              warn("Could not remove the sandbox", { ...at, error: reason(error) });
            },
          );
          await this.#workspace?.forget().catch(() => {});
        },
      );
    } catch (error) {
      this.#problem = reason(error);
      this.#unfit = true;
      warn("Attempt failed", { ...at, error: reason(error) });
    } finally {
      clearTimeout(deadline);
      clearTimeout(every);
      lease.signal.removeEventListener("abort", fenced);
      lease.close();
      for (const forget of [...this.#forget, ...this.#credentials]) forget();
    }
  }

  readonly #credential = async (purpose: "read" | "publish"): Promise<GitCredential> => {
    const given = await this.#in.hub.gitCredential(purpose);
    if (given) {
      const known = [given.password, authorization(given).slice("Basic ".length)];
      this.#credentials.push(this.#redact.add(...known), secrets.add(...known));
      // They live for minutes: what is older opens nothing any more.
      for (const forget of this.#credentials.splice(0, this.#credentials.length - 32)) forget();
    }
    return given;
  };

  async #work(mirror: ConstructorParameters<typeof Workspace>[0]["mirror"]) {
    const { assignment, hub, host, lease, config } = this.#in;
    const { job, repository } = assignment;
    const signal = AbortSignal.any([lease.signal, this.#over.signal]);
    this.#outbox.add("status", { phase: "preparing" });
    signal.throwIfAborted();
    const open = (sandbox: Sandbox | null) =>
      (this.#workspace = new Workspace({
        mirror,
        sandbox,
        assignment,
        credential: this.#credential,
        keeper: {
          // First what was said before: an older checkpoint on the host must not replace this.
          put: async (at, file) => {
            await this.#outbox.flush();
            return hub.keepWork(at, await readFile(file));
          },
          get: async (file) => writeFile(file, await hub.keptWork(), { mode: 0o600 }),
        },
        dir: join(config.SHIFT_NODE_DIR, "kept"),
        signal: lease.signal,
        say: (message) => this.#outbox.add("error", { message }),
      }));
    if (job.publishOnly) {
      const { base, branch } = await open(null).prepare(signal);
      this.#startSha = branch ?? base;
      await hub.start({ baseSha: base });
      return this.#end({ kind: "completed" });
    }
    const egress = this.#wayOut();
    this.#clean = false;
    this.#unfit = true;
    this.#sandbox = host.open(this.id, egress);
    const sandbox = await this.#sandbox;
    this.#unfit = false;
    signal.throwIfAborted();
    const workspace = open(sandbox);
    const start = await workspace.prepare(signal);
    this.#startSha = start.branch ?? start.base;
    await hub.start({ baseSha: start.base });

    const { setupCommand } = repository;
    if (setupCommand) await workspace.setup(() => this.#setup(sandbox, setupCommand, signal));
    signal.throwIfAborted();

    const engine = new Engine({
      sandbox,
      redact: this.#redact,
      emit: (type, data) => this.#outbox.add(type, data),
    });
    this.#engine = engine;
    engine.onLost = (error) => this.#end(this.#failure(error));
    engine.onWorking = () => this.#outbox.add("status", { phase: "working" });
    engine.onIdle = (result) =>
      void this.#idle(result).catch((error) => this.#end(this.#failure(error)));
    this.#outbox.add("status", { phase: "working" });
    const prompt = [
      job.prompt,
      start.earlier &&
        "Work of an earlier attempt no longer fits on this branch. It is on the local branch shift-earlier-work: take over what is still useful.",
      start.missing &&
        "The saved work of the earlier attempt is missing, whatever was said above. Look at what is here before you go on.",
    ]
      .filter(Boolean)
      .join("\n\n");
    const shared = pick(config.SHIFT_NODE_PASS_ENV);
    // A region or a profile name is no secret; keys and tokens are longer.
    this.#redact.add(...Object.values(shared).filter((v) => v.length >= 16));
    this.#unfit = true;
    await engine.start(assignment, prompt, shared, signal);
    this.#unfit = false;
    this.#worked = true;
    await this.#listen(engine);
  }

  /** Null: this machine lets jobs reach everything, and the project does not say otherwise. */
  #wayOut(): Egress | null {
    const { config, host, assignment } = this.#in;
    const { allowedHosts: project, profile } = assignment;
    const { SHIFT_NODE_EGRESS: mode, SHIFT_NODE_EGRESS_ALLOW: allow } = config;
    if (host.isolation === "process") {
      if (!project) return null;
      throw new JobError(
        "This project limits which hosts a job reaches. This node runs jobs without a container and cannot hold them to it: use a node with containers.",
      );
    }
    if (mode === "open" && !project) return null;
    this.#egress = new Egress(
      {
        mode,
        allow: allow.length || mode !== "allowlist" ? allow : [REGISTRIES],
        project,
        hub: profile.gateway?.baseUrl ?? config.SHIFT_URL,
      },
      (host, why) =>
        this.#outbox.add("error", { message: `Refused a connection to ${host}. ${why}` }),
    );
    return this.#egress;
  }

  async #setup(sandbox: Sandbox, command: string, signal: AbortSignal) {
    this.#outbox.add("status", { phase: "setup" });
    const minutes = this.#in.config.SHIFT_NODE_SETUP_MINUTES;
    this.#outbox.add("command", { itemId: "setup", command, status: "running" });
    let output = "";
    const failed = (exitCode: number | null, why: string) => {
      this.#outbox.add("command", { itemId: "setup", command, output, exitCode, status: "failed" });
      return new JobError(`The project's setup command ${why}. Its output is in the log.`);
    };
    const result = await sandbox
      .run(["sh", "-c", command], {
        env: { CI: "1" },
        signal,
        timeoutMs: minutes * 60_000,
        onOutput: (text) => (output = (output + text).slice(-10_000)),
      })
      .catch((error) => {
        signal.throwIfAborted();
        throw failed(null, reason(error));
      });
    if (result.code !== 0) throw failed(result.code, `failed (exit ${result.code})`);
    this.#outbox.add("command", {
      itemId: "setup",
      command,
      output,
      exitCode: 0,
      status: "completed",
    });
  }

  /** Hands people's input to the engine, one at a time and each once. */
  async #listen(engine: Engine) {
    const { assignment, hub } = this.#in;
    let after = assignment.inputCursor;
    while (!this.#over.signal.aborted) {
      const closing = this.#closing;
      const poll = new AbortController();
      this.#wake = () => poll.abort();
      // Asking with `after` also tells the hub that everything up to it has arrived.
      const answer = await hub
        .inputs({ after, wait: closing ? 0 : 25 }, poll.signal)
        .catch((error) => {
          if (poll.signal.aborted) return null;
          throw error;
        });
      if (!answer) continue;
      if (!answer.inputs.length && closing && this.#closing)
        return this.#end({ kind: "completed" });
      for (const input of answer.inputs) {
        after = input.seq;
        if (input.kind === "finish") {
          // What came after it stays unconfirmed, and the hub sends the agent back for it.
          await hub.inputs({ after, wait: 0 });
          return this.#end({ kind: "completed" });
        }
        await this.#deliver(engine, input).catch((error) => {
          this.#outbox.add("error", { message: `Could not reach the agent: ${reason(error)}` });
        });
      }
    }
  }
  async #deliver(engine: Engine, input: Exclude<JobInput, { kind: "finish" }>) {
    if (input.kind === "message") {
      this.#closing = false;
      await engine.message(input.text);
    } else if (input.kind === "interrupt") await engine.interrupt();
    else if (input.kind === "answer") await engine.answer(input);
  }

  async #idle(result: Result) {
    const { interactive } = this.#in.assignment.job;
    if (!interactive && result.outcome === "completed") {
      this.#closing = true;
      this.#wake();
      return;
    }
    if (!interactive && result.outcome === "failed")
      return this.#end({ kind: "failed", error: result.error ?? "The agent failed." });
    // Saved first, so whoever sees the job waiting sees its work kept too.
    await this.#save();
    this.#report();
    this.#outbox.add("status", {
      phase: "idle",
      ...(result.outcome === "interrupted" && { message: "Interrupted." }),
    });
  }

  #report() {
    const usage = this.#engine?.usage;
    if (usage) this.#outbox.usage(usage);
  }

  /** Checkpoints one after another. A failed one is tried again with the next. */
  #save(): Promise<boolean> {
    this.#saving = this.#saving
      .then(async () => {
        if (!this.#engine || !this.#workspace) return false;
        this.lease.signal.throwIfAborted();
        this.#report();
        const done = await this.#workspace.checkpoint();
        this.#unsaved = false;
        if (!done) return true;
        this.#saved = true;
        this.#outbox.add("checkpoint", done);
        await this.#show(done.sha);
        return true;
      })
      .catch((error) => {
        if (this.lease.signal.aborted) return false;
        this.#problem = `Could not save a checkpoint: ${reason(error)}`;
        warn("Checkpoint failed", { attempt: this.id, error: reason(error) });
        if (!this.#unsaved)
          this.#outbox.add("error", {
            message: `The newest work is not saved: ${reason(error)}`.slice(0, 4000),
            retryable: true,
          });
        this.#unsaved = true;
        return false;
      });
    return this.#saving;
  }

  /** Lets people read the change as it is. That it fails is no reason to lose anything. */
  async #show(sha: string, held?: Outcome["held"]) {
    try {
      const { files, patch, ...change } = await this.#workspace!.change(sha, held);
      await this.#in.hub.diff({
        ...change,
        files: this.#redact
          .deep(files)
          .map((f) => ({ ...f, path: storable(f.path), patch: f.patch && storable(f.patch) })),
        patch: patch && storable(this.#redact.text(patch)),
      });
    } catch (error) {
      this.lease.signal.throwIfAborted();
      warn("Could not show the change", { attempt: this.id, error: reason(error) });
    }
  }

  /** The agent has stopped. Takes its work out and tells the hub how it ended. */
  async #conclude(verdict: Verdict): Promise<Verdict> {
    const { hub, assignment } = this.#in;
    let ending = verdict;
    let outcome: Partial<Outcome> = {};
    let held: string | null = null;
    await this.#engine?.written();
    this.#report();
    if (verdict.kind === "completed" && !assignment.job.readOnly && this.#workspace)
      ({ ending, outcome, held } = await this.#publish(this.#workspace));
    else if (this.#engine) {
      const saved = await this.#save();
      if (ending.kind === "failed") {
        const kept = this.#saved ? "Its work is saved; retry to continue." : "";
        const error = `${ending.error} ${saved ? kept : "Its newest work could not be saved."}`;
        ending = { ...ending, error: error.trim() };
      }
    }

    const usage = this.#engine?.usage ?? null;
    if (ending.kind === "release") {
      // The machine may be going down: what the hub does not take soon, it finds out by the lease.
      await Promise.race([
        this.#outbox.flush().catch(() => {}),
        sleep(15_000, undefined, { ref: false }),
      ]);
      await hub.release(
        {
          reason: this.#redact.text(ending.reason).slice(0, 400),
          lastSeq: this.#outbox.lastSeq,
          ...(ending.cause && { cause: ending.cause }),
          ...(ending.done && { done: { summary: this.#summary() } }),
        },
        { retry: false },
      );
      return ending;
    }
    for (;;) {
      await this.#outbox.flush();
      try {
        await hub.finish({
          outcome: ending.kind,
          summary: this.#summary(),
          error: ending.kind === "failed" ? this.#redact.text(ending.error).slice(0, 4000) : null,
          ...(ending.kind === "failed" && ending.cause && { cause: ending.cause }),
          pushed: outcome.pushed ?? null,
          ...(outcome.publication && { publication: outcome.publication }),
          startSha: this.#startSha,
          headSha: outcome.headSha ?? null,
          held: held && this.#redact.text(held).slice(0, 1000),
          lastSeq: this.#outbox.lastSeq,
          usage,
        });
        return ending;
      } catch (error) {
        if (!isHubError(error, "sequence_gap") || error.acked === null) throw error;
        this.#outbox.rewind(error.acked);
      }
    }
  }

  #summary(): string | null {
    const said = this.#engine?.summary;
    return said ? this.#redact.text(said).slice(0, 12_000) : null;
  }

  /** The agent is done. Its work goes to the host, or stays where a later attempt or a person finds it. */
  async #publish(
    workspace: Workspace,
  ): Promise<{ ending: Verdict; outcome: Partial<Outcome>; held: string | null }> {
    this.#outbox.add("status", { phase: "publishing" });
    let kept = false;
    let problem: unknown = null;
    try {
      const { title } = this.#in.assignment.job;
      const clean = await workspace.commitRest(title.slice(0, 200) || "Work");
      await this.#save();
      if (!clean)
        throw new JobError("The agent stopped in the middle of a merge. Retry to let it finish.");
      for (let tries = 1; ; tries++)
        try {
          const outcome = await workspace.publish();
          const { held, pushed, headSha } = outcome;
          await this.#show(pushed?.headSha ?? headSha, held);
          return {
            ending: { kind: "completed" },
            outcome,
            held: held && `Not published: ${few(held.files)}. ${held.why}`,
          };
        } catch (error) {
          this.lease.signal.throwIfAborted();
          if (isHubError(error) || error instanceof JobError) throw error;
          problem = error;
          kept ||= await workspace.keep().then(
            () => true,
            (why) => {
              this.lease.signal.throwIfAborted();
              problem = new Error(`${reason(error)} ${reason(why)}`);
              return false;
            },
          );
          const refused = error instanceof HostError && error.refused;
          // While nobody else has the work, this node goes on trying for hours.
          if (refused || (kept && tries === 3) || tries === 100) break;
          await sleep(Math.min(300_000, 2000 * 2 ** (tries - 1)), undefined, {
            signal: this.lease.signal,
          });
        }
    } catch (error) {
      this.lease.signal.throwIfAborted();
      if (isHubError(error)) throw error;
      problem = error;
    }
    const why = reason(problem);
    const outcome = { publication: "kept" as const };
    warn("Did not publish", { attempt: this.id, error: why });
    if (problem instanceof JobError)
      return { ending: { kind: "failed", error: why, cause: "agent" }, outcome, held: null };
    if (kept && !(problem instanceof HostError && problem.refused))
      return {
        ending: { kind: "release", reason: why, cause: "host", done: true },
        outcome,
        held: null,
      };
    return { ending: { kind: "completed" }, outcome, held: why };
  }
}
