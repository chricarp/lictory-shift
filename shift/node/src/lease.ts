export class LeaseLost extends Error {
  constructor(message = "This attempt is no longer ours.") {
    super(message);
  }
}

/**
 * Whether an attempt is still ours, by this machine's monotonic clock. The hub counts from when it
 * handles a heartbeat; counting here from when we sent it means we always give up first.
 */
export class Lease {
  readonly #end = new AbortController();
  #timer: NodeJS.Timeout | null = null;
  #until = 0;

  constructor(sentAt: number, ms: number) {
    this.renew(sentAt, ms);
  }
  /** Aborts when the attempt is lost. After that nothing of it may reach the host or the hub. */
  get signal(): AbortSignal {
    if (this.#timer && performance.now() >= this.#until)
      this.lose("The hub did not renew the lease in time.");
    return this.#end.signal;
  }
  renew(sentAt: number, ms: number): void {
    if (this.signal.aborted) return;
    // A late answer to an early request must not shorten what a newer one gave.
    this.#until = Math.max(this.#until, sentAt + ms);
    if (this.#timer) clearTimeout(this.#timer);
    const left = this.#until - performance.now();
    if (left <= 0) return this.lose("The hub did not renew the lease in time.");
    this.#timer = setTimeout(
      () => this.lose("The hub did not renew the lease in time."),
      Math.ceil(left),
    );
  }
  lose(why?: string): void {
    this.close();
    this.#end.abort(new LeaseLost(why));
  }
  close(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }
}
