import { setTimeout as sleep } from "node:timers/promises";
import type { Assignment, JobInput } from "@lictory/shift-contracts/node-protocol";
import { REGISTRIES } from "@lictory/shift-contracts/network";
import type { Config } from "./config.ts";
import { Egress } from "./egress.ts";
import { Engine, type Result } from "./engine/engine.ts";
import type { GitCredential, Mirrors } from "./git.ts";
import { authorization } from "./git.ts";
import { isHubError, type AttemptHub } from "./hub.ts";
import type { Lease } from "./lease.ts";
import { info, reason, secrets, warn } from "./log.ts";
import { pick } from "./environment.ts";
import { Outbox } from "./outbox.ts";
import { redactor } from "./redact.ts";
import type { Sandbox, SandboxHost } from "./sandbox/sandbox.ts";
import { JobError, Workspace } from "./workspace.ts";

/** How an attempt ends. `release` puts the job back in the queue: the cause is this machine, not the job. */
type Verdict =
  | { kind: "completed" }
  | { kind: "failed"; error: string }
  | { kind: "release"; reason: string; planned?: boolean };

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
  #engine: Engine | null = null;
  #egress: Egress | null = null;
  #saving: Promise<boolean> = Promise.resolve(false);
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
    this.#end({ kind: "release", reason: why, planned });
  }
  #end(verdict: Verdict) {
    this.#verdict.resolve(verdict);
    this.#over.abort(new Error("The attempt ended."));
    this.#wake();
  }
  #failure(error: unknown): Verdict {
    const said = this.#redact.text(reason(error));
    if (error instanceof JobError) return { kind: "failed", error: said };
    if (isHubError(error, "lease_lost")) this.lease.lose(said);
    if (this.lease.signal.aborted) return { kind: "release", reason: said };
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
          error: "The job reached its time limit. Its work is saved; retry to continue.",
        }),
      // Longer waits overflow the timer.
      Math.min(2 ** 31 - 1, assignment.maxSeconds * 1000),
    );
    const every = setInterval(
      () => void this.#save(),
      this.#in.config.SHIFT_NODE_CHECKPOINT_SECONDS * 1000,
    );
    const fenced = () => this.#end({ kind: "release", reason: "Lost." });
    if (lease.signal.aborted) fenced();
    lease.signal.addEventListener("abort", fenced, { once: true });
    try {
      await mirrors.use(
        assignment.repository.key ?? assignment.repository.cloneUrl,
        async (mirror) => {
          this.#work(mirror).catch((error) => this.#end(this.#failure(error)));
          let verdict = await this.#verdict.promise;
          clearInterval(every);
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
      clearInterval(every);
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
    const egress = this.#wayOut();
    this.#clean = false;
    this.#unfit = true;
    this.#sandbox = host.open(this.id, egress);
    const sandbox = await this.#sandbox;
    this.#unfit = false;
    signal.throwIfAborted();
    const workspace = new Workspace({
      mirror,
      sandbox,
      assignment,
      credential: this.#credential,
      signal: lease.signal,
      say: (message) => this.#outbox.add("error", { message }),
    });
    this.#workspace = workspace;
    const start = await workspace.prepare(signal);
    await hub.start({ baseSha: start.base });

    if (repository.setupCommand) {
      await this.#setup(sandbox, repository.setupCommand, signal);
      await workspace.ignoreSetup();
    }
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
    const prompt = start.earlier
      ? `${job.prompt}\n\nWork of an earlier attempt no longer fits on this branch. It is on the local branch shift-earlier-work: take over what is still useful.`
      : job.prompt;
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
        if (done) this.#outbox.add("checkpoint", done);
        return true;
      })
      .catch((error) => {
        if (this.lease.signal.aborted) return false;
        this.#problem = `Could not save a checkpoint: ${reason(error)}`;
        warn("Checkpoint failed", { attempt: this.id, error: reason(error) });
        return false;
      });
    return this.#saving;
  }

  /** The agent has stopped. Takes its work out and tells the hub how it ended. */
  async #conclude(verdict: Verdict): Promise<Verdict> {
    const { hub, assignment } = this.#in;
    let pushed: Awaited<ReturnType<Workspace["publish"]>> = null;
    let ending = verdict;
    await this.#engine?.written();
    this.#report();
    if (verdict.kind === "completed" && !assignment.job.readOnly && this.#workspace) {
      this.#outbox.add("status", { phase: "publishing" });
      let saved = false;
      try {
        const clean = await this.#workspace.commitRest(
          assignment.job.title.slice(0, 200) || "Work",
        );
        // Also when publishing fails, the finished work is on the host.
        saved = await this.#save();
        if (!clean)
          throw new JobError("The agent stopped in the middle of a merge. Retry to let it finish.");
        pushed = await this.#publish(this.#workspace);
      } catch (error) {
        this.lease.signal.throwIfAborted();
        if (isHubError(error)) throw error;
        const kept = saved
          ? "The work is saved but not published."
          : "The work could not be published.";
        ending = { kind: "failed", error: `${kept} ${reason(error)}` };
      }
    } else if (this.#engine) await this.#save();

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
          ...(ending.planned && { cause: "node" as const }),
        },
        { retry: false },
      );
      return ending;
    }
    const summary = this.#engine?.summary;
    for (;;) {
      await this.#outbox.flush();
      try {
        await hub.finish({
          outcome: ending.kind,
          summary: summary ? this.#redact.text(summary).slice(0, 12_000) : null,
          error: ending.kind === "failed" ? this.#redact.text(ending.error).slice(0, 4000) : null,
          pushed,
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

  /** A host that is briefly away should not cost a finished job. */
  async #publish(workspace: Workspace) {
    for (let tries = 1; ; tries++)
      try {
        return await workspace.publish();
      } catch (error) {
        this.lease.signal.throwIfAborted();
        if (error instanceof JobError || isHubError(error) || tries === 3) throw error;
        await sleep(2000 * tries, undefined, { signal: this.lease.signal });
      }
  }
}
