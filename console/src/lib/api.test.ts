import { expect, onTestFinished, test, vi } from "vitest";
import { Failure, onSilence, read, send } from "./api.ts";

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
  const once = { method: "POST", headers: { "idempotency-key": "one" } };
  await expect(send("/jobs", once, 20)).rejects.toMatchObject({ kind: "offline", unsure: false });
  expect(onSilence.run).toHaveBeenCalledTimes(3);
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

test.each([200, 502])("an act whose %i body never comes is still uncertain", async (status) => {
  const fetching = vi.spyOn(globalThis, "fetch").mockImplementation(
    async (_, init) =>
      new Response(
        new ReadableStream({
          start(controller) {
            init!.signal!.addEventListener("abort", () => controller.error(init!.signal!.reason));
          },
        }),
        { status },
      ),
  );
  onTestFinished(() => fetching.mockRestore());
  const act = read(send("/approve", { method: "POST" }, 20));
  await expect(
    Promise.race([act, new Promise((resolve) => setTimeout(resolve, 200))]),
  ).rejects.toMatchObject({ unsure: true });
});

test.each([
  [JSON.stringify({ error: { kind: "unavailable", message: "GitLab is away." } }), false],
  ["<html>Bad gateway</html>", true],
])("a failed act is uncertain only without the hub's own reason: %s", async (body, unsure) => {
  const fetching = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response(body, { status: 503 }));
  onTestFinished(() => fetching.mockRestore());
  await expect(send("/approve", { method: "POST" })).rejects.toMatchObject({ unsure });
});

test("a slow diff gets longer than a decision", async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  never();
  const over = vi.fn();
  void send("/api/v1/jobs/id/diff").catch(over);
  await vi.advanceTimersByTimeAsync(31_000);
  expect(over).not.toHaveBeenCalled();
  await vi.runAllTimersAsync();
  expect(over).toHaveBeenCalled();
});
