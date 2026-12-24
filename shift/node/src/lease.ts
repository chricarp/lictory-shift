export class LeaseLost extends Error {
  constructor(message = "This attempt is no longer ours.") {
    super(message);
  }
}
/** The hub is away. The attempt may still be ours, but nobody can say so. */
export class HubAway extends Error {
  constructor() {
    super("The hub has not answered for too long. This waits until it does.");
  }
}

/**
 * Whether an attempt is still ours, by this machine's monotonic clock. The hub counts from when it
 * handles a heartbeat; counting here from when we sent it means we always stop first.
 *
 * It ends only when the hub says so. When the hub just does not answer in time the attempt stands
 * still, because someone else may have it, and goes on if the hub then says that nobody does.
 */
export class Lease {
  readonly #lost = new AbortController();
  #holding = new AbortController();
  #back: PromiseWithResolvers<void> | null = null;
  #timer: NodeJS.Timeout | null = null;
  #until = 0;

  constructor(sentAt: number, ms: number) {
    this.renew(sentAt, ms);
  }
  /** Aborts when the attempt is lost. After that nothing of it may reach the host or the hub. */
  get signal(): AbortSignal {
    return this.#lost.signal;
  }
  /** Aborts also when the hub is away for too long. For whatever changes something outside of here. */
  get holding(): AbortSignal {
    if (performance.now() >= this.#until) this.#expire();
    return this.#holding.signal;
  }
  get held(): boolean {
    return !this.holding.aborted;
  }
  /** Resolves while it is ours for certain. Rejects when it is lost. */
  async back(): Promise<void> {
    this.signal.throwIfAborted();
    if (!this.held) await this.#back!.promise;
  }

  #expire() {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    if (this.#holding.signal.aborted) return;
    this.#back = Promise.withResolvers();
    // Nobody may be waiting for it.
    this.#back.promise.catch(() => {});
    this.#holding.abort(new HubAway());
  }
  renew(sentAt: number, ms: number): void {
    if (this.signal.aborted) return;
    // A late answer to an early request must not shorten what a newer one gave.
    this.#until = Math.max(this.#until, sentAt + ms);
    if (this.#timer) clearTimeout(this.#timer);
    const left = this.#until - performance.now();
    if (left <= 0) return this.#expire();
    this.#timer = setTimeout(() => this.#expire(), Math.ceil(left));
    if (!this.#holding.signal.aborted) return;
    this.#holding = new AbortController();
    this.#back?.resolve();
    this.#back = null;
  }
  lose(why?: string): void {
    if (this.signal.aborted) return;
    const lost = new LeaseLost(why);
    this.#until = 0;
    this.#lost.abort(lost);
    this.close();
    this.#holding.abort(lost);
    this.#back?.reject(lost);
  }
  close(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }
}
