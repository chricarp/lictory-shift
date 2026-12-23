import { QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import type { JobDetail } from "@lictory/shift-contracts/api";
import { applyLive, client, openedByName, refreshJob } from "./queries.ts";

afterEach(() => {
  client.clear();
  vi.unstubAllGlobals();
});

test("live notices leave unrelated lists alone and refresh available agents", () => {
  const doc = { hidden: false };
  vi.stubGlobal("document", doc);
  const observe = (...key: unknown[]) => {
    client.setQueryData(key, { jobs: [] });
    return () => client.getQueryState(key)?.isInvalidated;
  };
  const recent = observe("jobs", "pages", { states: ["completed"], projectId: "here" });
  const running = observe("jobs", { states: ["running"], projectId: "here" });
  const other = observe("jobs", { states: ["running"], projectId: "elsewhere" });
  const agents = observe("settings", "agents", { projectId: "here" });
  applyLive({ topic: "log", id: "one", projectId: "here" });
  expect(running()).toBe(false);
  applyLive({ topic: "node", id: "machine" });
  expect(agents()).toBe(true);
  expect(running()).toBe(false);
  applyLive({ topic: "job", id: "one", projectId: "here", states: ["assigned", "running"] });
  expect(running()).toBe(true);
  expect(other()).toBe(false);
  expect(recent()).toBe(false);
  doc.hidden = true;
  applyLive({ topic: "job", id: "two", projectId: "here", states: ["completed"] });
  expect(recent()).toBe(false);
});

test("a job opened by its name is found by its ID, where the notices are", () => {
  const job = { id: "job1", name: "PAY-30" } as JobDetail;
  expect(openedByName("PAY-30", job)).toBe(true);
  expect(client.getQueryData(["job", "job1"])).toBe(job);
  expect(openedByName("job1", job)).toBe(false);
});

test("a notice during a read schedules one more read without canceling the first", async () => {
  const gate = Promise.withResolvers<string>();
  const signals: AbortSignal[] = [];
  const observer = new QueryObserver(client, {
    queryKey: ["job", "one"],
    queryFn: ({ signal }) => {
      signals.push(signal);
      return signals.length === 1 ? gate.promise : Promise.resolve("new");
    },
  });
  const stop = observer.subscribe(() => {});
  try {
    const refresh = Promise.all([refreshJob("one"), refreshJob("one")]);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);
    gate.resolve("old");
    await refresh;
    expect(observer.getCurrentResult().data).toBe("new");
    expect(signals).toHaveLength(2);
  } finally {
    stop();
  }
});
