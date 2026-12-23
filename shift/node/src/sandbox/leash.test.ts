import { expect, onTestFinished, test, vi } from "vitest";
import { Leash } from "./leash.ts";

test("a sandbox that never says it is ready is given up", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  const leash = new Leash(["sleep", "60"], { PATH: process.env.PATH! });
  onTestFinished(() => leash.drop());
  let over = false;
  leash.ready.catch(() => (over = true));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(over).toBe(false);
  await vi.advanceTimersByTimeAsync(180_000);
  await expect(leash.ready).rejects.toThrow("not ready");
});
