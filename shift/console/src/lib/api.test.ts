import { expect, onTestFinished, test, vi } from "vitest";
import { Failure, onSilence, send } from "./api.ts";

const never = () => {
  const fetching = vi.spyOn(globalThis, "fetch").mockImplementation(
    (_, init) =>
      new Promise((_, reject) => {
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
      }),
  );
  onTestFinished(() => fetching.mockRestore());
};

test("an act nobody answers settles, and has the stream look whether anybody is there", async () => {
  never();
  onSilence.run = vi.fn();
  const act = send("/approve", { method: "POST" }, 20);
  await expect(act).rejects.toMatchObject({ kind: "offline", unsure: true });
  await expect(send("/job", {}, 20)).rejects.toMatchObject({ kind: "offline", unsure: false });
  expect(onSilence.run).toHaveBeenCalledTimes(2);
});

test("a slow upload has time for its size", async () => {
  never();
  const over = vi.fn();
  void send("/files", { method: "POST", body: new Blob(["x".repeat(10_000)]) }, 20).catch(over);
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(over).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(over).toHaveBeenCalled());
});

test("a request its own page gave up is no failure of the hub", async () => {
  never();
  const page = new AbortController();
  const reading = send("/job", { signal: page.signal });
  page.abort();
  await expect(reading).rejects.not.toBeInstanceOf(Failure);
});
