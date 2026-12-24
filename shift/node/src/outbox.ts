import {
  boundEvent,
  eventLimits,
  nodeEventData,
  type NodeEvent,
  type NodeEventType,
  type Usage,
  wholeRequest,
} from "@lictory/shift-contracts/events";
import { isHubError, type AttemptHub } from "./hub.ts";
import type { Redactor } from "./redact.ts";

/** What may wait while the hub is away. An agent that says more in a lease's time is no use to anyone. */
const MAX_WAITING = 32 * 2 ** 20;

/** Numbers an attempt's events and delivers each exactly once, in order, however often the network fails. */
export class Outbox {
  readonly #send: AttemptHub["events"];
  readonly #redact: Redactor;
  /** Sent or not, but not confirmed. The first one has sequence `#acked + 1`. */
  #open: NodeEvent[] = [];
  #size: number[] = [];
  #waiting = 0;
  #acked = 0;
  #usage: Usage | null = null;
  #usageSent: string | null = null;
  #running: Promise<void> | null = null;
  #failed: unknown = null;
  #wake: (() => void) | null = null;
  readonly #delayMs: number;
  readonly #onError: (error: unknown) => void;

  constructor(
    send: AttemptHub["events"],
    redact: Redactor,
    /** The hub refuses events for good. Nothing more is sent. */
    onError: (error: unknown) => void,
    delayMs = 150,
  ) {
    this.#send = send;
    this.#redact = redact;
    this.#onError = onError;
    this.#delayMs = delayMs;
  }

  /** Goes on behind the events of a killed run: the hub, which drops what it has, says how many those are. */
  async takeUp(): Promise<void> {
    const first = { seq: 1, type: "status" as const, at: new Date().toISOString() };
    const { acked } = await this.#send({ events: [{ ...first, data: { phase: "saving" } }] });
    this.#acked = acked;
  }

  get lastSeq(): number {
    return this.#acked + this.#open.length;
  }

  /** False: the hub would refuse it, so only that it was there is said. */
  add(type: NodeEventType, data: Record<string, unknown>): boolean {
    if (this.#failed) return false;
    if (this.#waiting > MAX_WAITING) {
      this.#fail(new Error("The agent says more than the hub takes."));
      return false;
    }
    const redacted = this.#redact.deep(data);
    let clean = type === "request" ? (wholeRequest(redacted) ?? {}) : boundEvent(redacted);
    // One event the hub refuses would block every later one, so nothing it refuses is queued.
    const fits = nodeEventData[type].safeParse(clean).success;
    if (!fits)
      clean = {
        message:
          type === "request"
            ? "The agent asked for something too long for a person to check. It was told to ask for less at a time."
            : `An event of type ${type} could not be recorded.`,
        retryable: false,
      };
    const kind = fits ? type : "error";
    const event = { seq: this.lastSeq + 1, type: kind, at: new Date().toISOString(), data: clean };
    this.#open.push(event);
    const size = Buffer.byteLength(JSON.stringify(event)) + 1;
    this.#size.push(size);
    this.#waiting += size;
    if (this.#open.length >= eventLimits.batch) this.#wake?.();
    this.#start();
    return fits;
  }

  /** The attempt's running total. Travels with the next events. */
  usage(total: Usage): void {
    this.#usage = total;
  }

  /** Resolves when the hub has everything added so far. */
  async flush(): Promise<void> {
    while (this.#open.length) {
      if (this.#failed) throw this.#failed;
      this.#wake?.();
      this.#start();
      await this.#running;
    }
    if (this.#failed) throw this.#failed;
  }

  /** The hub has less than we thought: after `sequence_gap` on another call. */
  rewind(acked: number): void {
    if (acked < this.#acked)
      throw new Error("The hub lost events it had confirmed. This attempt cannot continue.");
    this.#confirm(acked);
  }

  #confirm(acked: number) {
    const done = acked - this.#acked;
    if (done <= 0) return;
    this.#open.splice(0, done);
    for (const size of this.#size.splice(0, done)) this.#waiting -= size;
    this.#acked = acked;
  }

  #start() {
    if (this.#running || this.#failed) return;
    this.#running = this.#run()
      .catch((error) => this.#fail(error))
      .finally(() => {
        this.#running = null;
      });
  }
  #fail(error: unknown) {
    if (this.#failed) return;
    this.#failed = error;
    this.#onError(error);
  }

  async #run() {
    // A moment for more to join, so a busy agent costs few requests.
    if (this.#open.length < eventLimits.batch)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.#delayMs);
        this.#wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    this.#wake = null;
    while (this.#open.length) {
      let count = 0;
      let bytes = 0;
      while (
        count < this.#open.length &&
        count < eventLimits.batch &&
        (count === 0 || bytes + this.#size[count]! <= eventLimits.batchBytes)
      )
        bytes += this.#size[count++]!;
      const usage = this.#usage;
      const total = JSON.stringify(usage);
      try {
        const { acked } = await this.#send({
          events: this.#open.slice(0, count),
          ...(usage && total !== this.#usageSent && { usage }),
        });
        this.#usageSent = total;
        this.#confirm(acked);
      } catch (error) {
        if (
          !isHubError(error, "sequence_gap") ||
          error.acked === null ||
          error.acked > this.lastSeq
        )
          throw error;
        this.rewind(error.acked);
      }
    }
  }
}
