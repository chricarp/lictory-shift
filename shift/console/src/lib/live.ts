import type { LiveEvent } from "@lictory/shift-contracts/api";
import { Failure } from "./api.ts";

export type LiveState = "connecting" | "live" | "offline";
type Options = {
  open(signal: AbortSignal): Promise<Response>;
  onEvent(event: LiveEvent): void;
  /** `missed`: the stream was down before, so anything may have changed. */
  onState(state: LiveState, missed: boolean): void;
  /** The hub pings every 20 seconds; silence for longer means a dead connection. */
  silenceMs?: number;
  /** Before the n-th retry in a row. */
  delay?(failures: number): number;
};
const backoff = (failures: number) =>
  Math.min(30_000, 500 * 2 ** (failures - 1)) * (0.75 + Math.random() / 2);

/** Asks every few seconds until the hub answers anything, also a no. For a page without a stream. */
export function untilAnswered(ask: () => Promise<unknown>, then: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  let over = false;
  const away = (error: unknown) =>
    error instanceof Failure && ["offline", "unavailable"].includes(error.kind);
  const next = () => {
    timer = setTimeout(() => {
      const answered = () => void (over || then());
      ask().then(answered, (error) => (away(error) ? over || next() : answered()));
    }, 5000);
  };
  next();
  return () => {
    over = true;
    clearTimeout(timer);
  };
}

/** Reads `text/event-stream` frames, however the network cuts them. */
export async function* readFrames(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<{ event: string; data: string }> {
  const reader = body
    .pipeThrough(new TextDecoderStream() as never)
    .getReader() as ReadableStreamDefaultReader<string>;
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += value;
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop()!;
      for (const frame of frames) {
        let event = "message";
        const data: string[] = [];
        for (const line of frame.split(/\r?\n/)) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        }
        yield { event, data: data.join("\n") };
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

/**
 * Keeps one live stream open until closed. `EventSource` cannot tell a signed-out session from a
 * network that is down, so this reads it with `fetch`.
 */
export function openLive({
  open,
  onEvent,
  onState,
  silenceMs = 45_000,
  delay = backoff,
}: Options): { close(): void; retry(): void; restart(): void } {
  let closed = false;
  let failures = 0;
  let wake = () => {};
  let current = new AbortController();

  const run = async () => {
    let missed = false;
    while (!closed) {
      current = new AbortController();
      const { signal } = current;
      let silence: ReturnType<typeof setTimeout> | undefined;
      const heard = () => {
        clearTimeout(silence);
        silence = setTimeout(() => current.abort(), silenceMs);
      };
      try {
        heard();
        const response = await open(signal);
        for await (const frame of readFrames(response.body!)) {
          if (closed) break;
          heard();
          if (frame.event === "ready") {
            failures = 0;
            onState("live", missed);
            missed = true;
          } else if (frame.event === "change") {
            const batch = JSON.parse(frame.data) as LiveEvent | LiveEvent[];
            for (const event of Array.isArray(batch) ? batch : [batch]) onEvent(event);
          }
        }
      } catch (error) {
        if (error instanceof Failure && ["unauthenticated", "forbidden"].includes(error.kind)) {
          clearTimeout(silence);
          return;
        }
      }
      clearTimeout(silence);
      current.abort();
      if (closed) return;
      missed = true;
      failures++;
      // A hub that restarts drops the stream once; saying "offline" for that would only alarm.
      if (failures > 1) onState("offline", true);
      else onState("connecting", true);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay(failures));
        wake = () => (clearTimeout(timer), resolve());
      });
    }
  };
  onState("connecting", false);
  void run();
  return {
    close: () => {
      closed = true;
      current.abort();
      wake();
    },
    /** Tries now instead of waiting longer. */
    retry: () => wake(),
    /** Opens a new stream even if this one looks alive: after the network changed it may be dead. */
    restart: () => {
      current.abort();
      wake();
    },
  };
}
