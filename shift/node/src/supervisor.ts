import { startTunnels } from "./tunnel.ts";
import { setTimeout as sleep } from "node:timers/promises";
import {
  HEARTBEAT_SECONDS,
  LEASE_SECONDS,
  MAX_POLL_SECONDS,
  type Assignment,
  type MachineReport,
} from "@lictory/shift-contracts/node-protocol";
import { Attempt } from "./attempt.ts";
import type { Config } from "./config.ts";
import { Mirrors } from "./git.ts";
import { HubClient, isHubError } from "./hub.ts";
import { Lease } from "./lease.ts";
import { info, reason, secrets, warn } from "./log.ts";
import { inspect, report } from "./machine.ts";
import { containerHost, ENGINE_IN_IMAGE } from "./sandbox/container.ts";
import { processHost } from "./sandbox/process.ts";
import type { SandboxHost } from "./sandbox/sandbox.ts";
import { readFile, rm } from "node:fs/promises";
import { State, type Identity } from "./state.ts";
import { Installation } from "./update.ts";

/** Keeps one machine working: takes jobs while there is room and holds their leases. */
export class Supervisor {
  readonly #config: Config;
  readonly #state: State;
  readonly #hub: HubClient;
  readonly #credential: string;
  readonly #host: SandboxHost;
  readonly #mirrors: Mirrors;
  readonly #found: Pick<MachineReport, "engineVersion" | "harnesses">;
  readonly #attempts = new Map<string, { attempt: Attempt; done: Promise<void> }>();
  /** Aborts when no more work is taken. */
  readonly #drain = new AbortController();
  #accepts = true;
  #leaseMs = LEASE_SECONDS * 1000;
  #lastError: { message: string; at: string } | null = null;
  #freeDisk = Number.POSITIVE_INFINITY;
  #sleeper: AbortController | null = null;
  /** The hub answered once, so its lease time is known. */
  readonly #met = Promise.withResolvers<void>();
  #stopped = false;
  readonly #installation: Installation | null;
  /** The version this node is on its way to. */
  #updating: string | null = null;
  /** Running jobs may end, new ones do not start. */
  #waiting = false;
  #worked = false;
  /** A claim is on its way and may bring a job. */
  #starting = false;
  #switchTo: string | null = null;

  private constructor(input: {
    config: Config;
    state: State;
    identity: Identity;
    host: SandboxHost;
    found: Pick<MachineReport, "engineVersion" | "harnesses">;
    installation: Installation | null;
  }) {
    this.#installation = input.installation;
    if (this.#installation?.failed)
      this.#failed(
        `Node ${this.#installation.failed} did not start here, so the one before runs again. The log says why. Run the installer again to retry.`,
      );
    this.#config = input.config;
    this.#state = input.state;
    this.#credential = input.identity.credential;
    this.#hub = new HubClient(input.config.SHIFT_URL, input.identity.credential);
    this.#host = input.host;
    this.#mirrors = new Mirrors(input.state.mirrors);
    this.#found = input.found;
  }

  /** Joins the hub if this machine has not, and ends what an earlier run left. */
  static async open(config: Config): Promise<Supervisor> {
    const state = new State(config.SHIFT_NODE_DIR);
    await state.open();
    try {
      const { SHIFT_NODE_INSTALL, SHIFT_NODE_TOKEN_FILE } = config;
      const installation = SHIFT_NODE_INSTALL ? new Installation(SHIFT_NODE_INSTALL, config) : null;
      await installation?.open();
      let identity = await state.identity();
      const hostFor = (nodeId: string) =>
        config.SHIFT_NODE_ISOLATION === "container"
          ? containerHost({ config, nodeId })
          : processHost({ dir: state.attempts, nodeId, engine: config.SHIFT_ENGINE });
      const engine =
        config.SHIFT_NODE_ISOLATION === "container"
          ? ["node", ENGINE_IN_IMAGE]
          : [process.execPath, config.SHIFT_ENGINE];
      if (identity && identity.url !== config.SHIFT_URL)
        throw new Error(
          `This node belongs to ${identity.url}. Set SHIFT_NODE_DIR to another folder to join ${config.SHIFT_URL}.`,
        );
      const host = hostFor(identity?.nodeId ?? "new");
      // Before the one-time token is used, so a machine that cannot work does not spend it.
      if (identity) await host.sweep().then((n) => n && info("Ended leftovers", { count: n }));
      await host.check();
      const found = await inspect(host, engine);
      if (!identity) {
        const token =
          config.SHIFT_NODE_TOKEN ??
          (SHIFT_NODE_TOKEN_FILE &&
            (await readFile(SHIFT_NODE_TOKEN_FILE, "utf8").catch(() => "")).trim());
        secrets.add(token);
        if (!token)
          throw new Error(
            "This machine has not joined. Create a node in Shift and set SHIFT_NODE_TOKEN.",
          );
        const joined = await new HubClient(config.SHIFT_URL, null).enroll({
          token,
          name: config.SHIFT_NODE_NAME,
          machine: report(config, found, await state.freeDiskMb()),
        });
        identity = { url: config.SHIFT_URL, nodeId: joined.nodeId, credential: joined.credential };
        await state.saveIdentity(identity);
        info("Joined", { organization: joined.organization, pool: joined.pool });
      }
      if (SHIFT_NODE_TOKEN_FILE) await rm(SHIFT_NODE_TOKEN_FILE, { force: true });
      secrets.add(identity.credential);
      if (host.isolation === "process")
        warn(
          "Jobs run as this user without a container. Use this only where one team trusts all of its work.",
        );
      const supervisor = new Supervisor({
        config,
        state,
        identity,
        host: hostFor(identity.nodeId),
        found,
        installation,
      });
      await supervisor.#mirrors.sweep();
      return supervisor;
    } catch (error) {
      await state.close();
      throw error;
    }
  }

  /** Runs until `drain`. Rejects when the hub no longer knows this node. */
  async run(): Promise<void> {
    const { SHIFT_URL, SHIFT_TUNNEL_HUBS } = this.#config;
    const disconnect = startTunnels(
      SHIFT_TUNNEL_HUBS.length ? SHIFT_TUNNEL_HUBS : [SHIFT_URL],
      this.#credential,
      (id) => this.attempt(id),
    );
    const beating = this.#beat();
    beating.catch(() => {});
    const taking = Promise.all([this.#returnLeases(), this.#met.promise]).then(() => this.#take());
    taking.catch(() => {});
    try {
      await Promise.race([beating, taking]);
    } finally {
      this.#drain.abort();
      this.#met.resolve();
      await taking.catch(() => {});
      await Promise.all([...this.#attempts.values()].map((a) => a.done));
      this.#sleeper?.abort();
      this.#stopped = true;
      disconnect();
      if (this.#switchTo) await this.#installation!.switch(this.#switchTo);
      await this.#state.close();
    }
  }

  /** Takes the version the hub offers. Nothing here changes until the new one is ready. */
  async #update(offer: { version: string; sha256: string }) {
    const installation = this.#installation!;
    this.#updating = offer.version;
    try {
      info("Getting a new version", { version: offer.version });
      await installation.fetch(offer, this.#host);
    } catch (error) {
      this.#updating = null;
      this.#failed(`Could not get node ${offer.version}: ${reason(error)}`);
      return warn("Could not update", { version: offer.version, error: reason(error) });
    }
    this.#waiting = true;
    info("Waiting for running jobs", { running: this.#attempts.size });
    const { signal } = this.#drain;
    const until = Date.now() + this.#config.SHIFT_NODE_UPDATE_WAIT_MINUTES * 60_000;
    while ((this.#attempts.size || this.#starting) && Date.now() < until && !signal.aborted)
      await sleep(250, undefined, { signal }).catch(() => {});
    if (signal.aborted) return;
    this.#switchTo = offer.version;
    this.drain("The node takes a new version.");
  }

  /** Takes nothing new, saves what runs and gives it back. */
  drain(why = "The node is shutting down."): void {
    if (this.#drain.signal.aborted) return;
    info("Draining", { running: this.#attempts.size });
    this.#drain.abort();
    this.#met.resolve();
    for (const { attempt } of this.#attempts.values()) attempt.release(why, true);
  }

  attempt(id: string): Attempt | null {
    return this.#attempts.get(id)?.attempt ?? null;
  }

  /** What a killed run still held. The hub queues those jobs again now instead of when the lease ends. */
  async #returnLeases() {
    for (const { attemptId, leaseToken } of await this.#state.leases()) {
      try {
        await this.#hub
          .attempt(attemptId, leaseToken, AbortSignal.timeout(20_000))
          .release({ reason: "The node restarted.", lastSeq: 0 });
      } catch (error) {
        // Over already, or the hub is away: then the lease ends by itself.
        if (!isHubError(error, "lease_lost"))
          warn("Could not return a job", { attempt: attemptId, error: reason(error) });
      }
      await this.#state.dropLease(attemptId);
    }
  }

  #failed(message: string) {
    this.#lastError = { message: message.slice(0, 1000), at: new Date().toISOString() };
  }

  async #beat() {
    let away = false;
    while (!this.#stopped) {
      const sent = performance.now();
      try {
        this.#freeDisk = await this.#state.freeDiskMb();
        const running = [...this.#attempts.values()].map((a) => a.attempt);
        for (const { problem } of running) if (problem) this.#failed(problem);
        const answer = await this.#hub.heartbeat(
          {
            machine: {
              ...report(this.#config, this.#found, this.#freeDisk),
              ...(this.#installation && {
                updates: this.#installation.takesUpdates,
                updating: this.#updating,
                updateFailed: this.#installation.failed,
              }),
            },
            attempts: running.map((a) => ({ attemptId: a.id, leaseToken: a.leaseToken })),
            lastError: this.#lastError,
          },
          { timeoutMs: Math.max(2000, this.#leaseMs / 6) },
        );
        if (away) info("The hub is back");
        away = false;
        if (this.#accepts !== answer.acceptsWork)
          info(answer.acceptsWork ? "Taking work" : "Paused by the hub");
        this.#accepts = answer.acceptsWork;
        this.#leaseMs = (answer.leaseSeconds ?? LEASE_SECONDS) * 1000;
        this.#met.resolve();
        if (!this.#worked) await this.#installation?.works();
        this.#worked = true;
        if (answer.update && !this.#updating && this.#installation)
          void this.#update(answer.update);
        for (const { attemptId, held } of answer.attempts) {
          const lease = this.#attempts.get(attemptId)?.attempt.lease;
          if (held) lease?.renew(sent, this.#leaseMs);
          else lease?.lose("The hub gave this attempt to someone else.");
        }
      } catch (error) {
        if (isHubError(error, "unauthorized")) {
          for (const { attempt } of this.#attempts.values()) attempt.lease.lose();
          this.#drain.abort();
          throw new Error(
            `The hub no longer knows this node: ${error.message} Remove ${this.#state.dir} and enroll again.`,
            { cause: error },
          );
        }
        if (!away) warn("The hub does not answer", { error: reason(error) });
        away = true;
      }
      this.#guardDisk();
      this.#sleeper = new AbortController();
      const interval = Math.min(HEARTBEAT_SECONDS * 1000, this.#leaseMs / 6);
      await sleep(Math.max(0, interval - (performance.now() - sent)), undefined, {
        signal: this.#sleeper.signal,
      }).catch(() => {});
    }
  }

  /** A full disk breaks every job at once, so the youngest gives way before that. */
  #guardDisk() {
    const limit = this.#config.SHIFT_NODE_MIN_DISK_MB;
    if (this.#freeDisk >= limit) return;
    this.#failed(
      `Only ${this.#freeDisk} MB of disk are free. The node takes no work below ${limit} MB.`,
    );
    if (this.#freeDisk < limit / 2)
      [...this.#attempts.values()]
        .map((a) => a.attempt)
        .toSorted((a, b) => b.startedAt - a.startedAt)[0]
        ?.release("The node ran low on disk space.");
  }

  async #take() {
    const { signal } = this.#drain;
    const minDisk = this.#config.SHIFT_NODE_MIN_DISK_MB;
    while (!signal.aborted) {
      const free = this.#config.SHIFT_NODE_SLOTS - this.#attempts.size;
      const disk = await this.#state.freeDiskMb();
      if (free > 0 && disk < minDisk)
        await this.#mirrors.evict(async () => (await this.#state.freeDiskMb()) >= minDisk);
      if (
        free <= 0 ||
        !this.#accepts ||
        this.#waiting ||
        (await this.#state.freeDiskMb()) < minDisk
      ) {
        await Promise.race([
          sleep(1000, undefined, { signal }).catch(() => {}),
          ...[...this.#attempts.values()].map((a) => a.done),
        ]);
        continue;
      }
      const sent = performance.now();
      try {
        // Short against the lease, which counts from before the poll.
        const wait = Math.min(MAX_POLL_SECONDS, Math.floor(this.#leaseMs / 3000));
        this.#starting = true;
        const { assignment } = await this.#hub.claim({ freeSlots: free, wait }, signal);
        if (assignment) await this.#start(assignment, sent);
        this.#starting = false;
      } catch (error) {
        this.#starting = false;
        if (signal.aborted) return;
        if (!isHubError(error, "unavailable", "rate_limited")) {
          this.#failed(reason(error));
          warn("Could not take work", { error: reason(error) });
        }
        await sleep(2000 + Math.random() * 1000, undefined, { signal }).catch(() => {});
      }
    }
  }

  async #start(assignment: Assignment, sent: number) {
    const { attemptId, leaseToken } = assignment;
    secrets.add(leaseToken);
    await this.#state.saveLease({ attemptId, leaseToken });
    // The poll may have waited long, but the hub granted the lease after it began.
    const lease = new Lease(sent, this.#leaseMs);
    const attempt = new Attempt({
      assignment,
      hub: this.#hub.attempt(attemptId, leaseToken, lease.signal),
      lease,
      config: this.#config,
      host: this.#host,
      mirrors: this.#mirrors,
    });
    const done = attempt.run().finally(async () => {
      if (attempt.problem) this.#failed(attempt.problem);
      this.#attempts.delete(attemptId);
      await this.#state.dropLease(attemptId);
    });
    this.#attempts.set(attemptId, { attempt, done });
    this.#sleeper?.abort();
    if (this.#drain.signal.aborted) attempt.release("The node is shutting down.", true);
  }
}
