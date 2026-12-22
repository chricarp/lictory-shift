/** The time limit of a job. It runs only while its agent works. */
export class Clock {
  #left: number;
  #since: number | null = null;
  #timer: NodeJS.Timeout | null = null;
  readonly #stopped = new Set<string>();
  readonly #onEnd: () => void;

  constructor(ms: number, onEnd: () => void) {
    this.#left = ms;
    this.#onEnd = onEnd;
    this.#run();
  }
  /** It stands still until everyone who stopped it lets it go on. */
  stop(why: string): void {
    this.#stopped.add(why);
    this.#pause();
  }
  goOn(why: string): void {
    if (this.#stopped.delete(why) && !this.#stopped.size) this.#run();
  }
  end(): void {
    this.stop("end");
  }
  #pause() {
    if (this.#since === null) return;
    this.#left -= performance.now() - this.#since;
    this.#since = null;
    clearTimeout(this.#timer!);
  }
  #run() {
    this.#since = performance.now();
    // Longer waits overflow the timer.
    this.#timer = setTimeout(this.#onEnd, Math.min(2 ** 31 - 1, Math.max(0, this.#left)));
  }
}
