import { QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import { applyLive, client, refreshJob } from "./queries.ts";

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
  const profiles = observe("settings", "profiles", { projectId: "here" });
  applyLive({ topic: "log", id: "one", projectId: "here" });
  expect(running()).toBe(false);
  applyLive({ topic: "node", id: "machine" });
  expect(profiles()).toBe(true);
  expect(running()).toBe(false);
  applyLive({ topic: "job", id: "one", projectId: "here", states: ["assigned", "running"] });
  expect(running()).toBe(true);
  expect(other()).toBe(false);
  expect(recent()).toBe(false);
  doc.hidden = true;
  applyLive({ topic: "job", id: "two", projectId: "here", states: ["completed"] });
  expect(recent()).toBe(false);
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
