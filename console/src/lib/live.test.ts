import type { LiveEvent } from "@lictory/shift-contracts/api";
import { afterEach, expect, test, vi } from "vitest";
import { Failure } from "./api.ts";
import { openLive, readFrames, untilAnswered, type LiveState } from "./live.ts";
import { throttleByKey } from "./throttle.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const streamOf = (...parts: string[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(bytes(part));
      controller.close();
    },
  });
const ready = "event: ready\ndata: {}\n\n";
const change = (id: string) => `event: change\ndata: {"topic":"job","id":"${id}"}\n\n`;
/** A stream that stays open until it is aborted. */
const held = (signal: AbortSignal, ...parts: string[]) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(bytes(part));
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      },
    }),
  );
afterEach(() => void vi.useRealTimers());

test("a page that could not load asks until the hub is back, and then once", async () => {
  vi.useFakeTimers();
  const away = new Failure("unavailable", "The database is away.");
  const ask = vi.fn().mockRejectedValueOnce(away).mockRejectedValueOnce(away).mockResolvedValue(1);
  const then = vi.fn();
  const stop = untilAnswered(ask, then);
  await vi.advanceTimersByTimeAsync(11_000);
  expect(then).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(then).toHaveBeenCalledTimes(1);
  expect(ask).toHaveBeenCalledTimes(3);
  stop();
});

test("frames are whole however the network cuts them", async () => {
  const all = `${ready}${change("a")}: ping\n\nevent: change\r\ndata: one\r\ndata: two\r\n\r\n`;
  const whole: unknown[] = [];
  for await (const frame of readFrames(streamOf(all))) whole.push(frame);
  const cut: unknown[] = [];
  for await (const frame of readFrames(streamOf(...all))) cut.push(frame);
  expect(cut).toEqual(whole);
  expect(whole[1]).toEqual({ event: "change", data: '{"topic":"job","id":"a"}' });
  expect(whole[3]).toEqual({ event: "change", data: "one\ntwo" });
});

test("a dropped stream comes back and says that changes may have been missed", async () => {
  const states: [LiveState, boolean][] = [];
  const events: LiveEvent[] = [];
  let tries = 0;
  const live = openLive({
    delay: () => 1,
    onEvent: (e) => events.push(e),
    onState: (...state) => states.push(state),
    open: async (signal) => {
      tries++;
      if (tries === 1) return new Response(streamOf(ready, change("a")));
      if (tries < 4) throw new Failure("offline", "down");
      return held(
        signal,
        ready,
        'event: change\ndata: [{"topic":"job","id":"b"},{"topic":"log","id":"c"}]\n\n',
      );
    },
  });
  await vi.waitFor(() => expect(events.map((e) => e.id)).toEqual(["a", "b", "c"]));
  live.close();
  expect(states).toEqual([
    ["connecting", false],
    ["live", false],
    ["connecting", true],
    ["offline", true],
    ["offline", true],
    ["live", true],
  ]);
});

test("a connection that went silent is replaced", async () => {
  let tries = 0;
  const live = openLive({
    silenceMs: 20,
    delay: () => 1,
    onEvent: () => {},
    onState: () => {},
    open: async (signal) => (tries++, held(signal, ready)),
  });
  await vi.waitFor(() => expect(tries).toBeGreaterThan(2));
  live.close();
});

test("after the network changed a stream that still looks open is replaced", async () => {
  const states: LiveState[] = [];
  let tries = 0;
  const live = openLive({
    delay: () => 1,
    onEvent: () => {},
    onState: (state) => states.push(state),
    open: async (signal) => (tries++, held(signal, ready)),
  });
  await vi.waitFor(() => expect(states.at(-1)).toBe("live"));
  live.restart();
  await vi.waitFor(() => expect(tries).toBe(2));
  await vi.waitFor(() => expect(states).toEqual(["connecting", "live", "connecting", "live"]));
  live.close();
});

test("a session that ended is not asked for again, and nothing runs after closing", async () => {
  let tries = 0;
  openLive({
    delay: () => 1,
    onEvent: () => {},
    onState: () => {},
    open: async () => {
      tries++;
      throw new Failure("unauthenticated", "signed out");
    },
  });
  let others = 0;
  const closed = openLive({
    delay: () => 1,
    onEvent: () => {},
    onState: () => {},
    open: async () => (others++, new Response(streamOf(ready))),
  });
  closed.close();
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect([tries, others]).toEqual([1, 1]);
});

test("a throttled key runs at once, then never drops the last call, and does not hold up others", () => {
  vi.useFakeTimers();
  const runs: string[] = [];
  const go = throttleByKey(100, (key) => runs.push(key));
  go("a");
  go("a");
  go("a");
  go("b");
  expect(runs).toEqual(["a", "b"]);
  vi.advanceTimersByTime(100);
  expect(runs).toEqual(["a", "b", "a"]);
  vi.advanceTimersByTime(1000);
  expect(runs).toHaveLength(3);
});
