import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Clock } from "./clock.ts";

beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }));
afterEach(() => void vi.useRealTimers());

test("time runs only while nobody holds the clock", () => {
  const over = vi.fn<() => void>();
  const clock = new Clock(1000, over);
  vi.advanceTimersByTime(600);
  clock.stop("person");
  clock.stop("hub");
  vi.advanceTimersByTime(60_000);
  clock.goOn("person");
  // Two held it, and letting go twice counts once.
  clock.goOn("person");
  vi.advanceTimersByTime(60_000);
  expect(over).not.toHaveBeenCalled();
  clock.goOn("hub");
  vi.advanceTimersByTime(399);
  expect(over).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(over).toHaveBeenCalledOnce();
});

test("an ended clock never rings, whoever lets it go on", () => {
  const over = vi.fn<() => void>();
  const clock = new Clock(1000, over);
  clock.stop("hub");
  clock.end();
  clock.goOn("hub");
  vi.advanceTimersByTime(60_000);
  expect(over).not.toHaveBeenCalled();
});
