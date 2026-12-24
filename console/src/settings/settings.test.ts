import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { organizationOf, takeToken } from "../auth/link.ts";
import { cost } from "../lib/format.ts";
import { describeCron, presets } from "../projects/cron.ts";
import { auditQuery } from "./audit-query.ts";
import { draftOf, entryOf, halfPriced, optionsOf, optionsText, typedFor } from "./model-form.ts";
import { everyDay, lastDays, measured, ticks } from "./usage-days.ts";

test("the secret of a link leaves the address as soon as it is read", () => {
  let address = "";
  const token = takeToken(
    { hash: "#token=org_1.se%2Bcret", pathname: "/invite", search: "" },
    (url) => (address = url),
  );
  expect(token).toBe("org_1.se+cret");
  expect(address).toBe("/invite");
  expect(organizationOf(token!)).toBe("org_1");
  expect(organizationOf("setup-token")).toBe("");
});

test("a typed key is only for what it was typed for", () => {
  const typed = { target: "anthropic", value: "synthetic" };
  expect(typedFor(typed, "anthropic")).toBe("synthetic");
  expect(typedFor(typed, "self-hosted http://192.0.2.1")).toBe("");
  expect(typedFor(null, "")).toBe("");
});

test("editing a model keeps what the form does not show, and an empty price is unknown, not free", () => {
  const entry = {
    id: "m",
    label: "Model M",
    price: {
      input: 5e6,
      cachedInput: 5e5,
      cacheWrite: 6_250_000,
      output: 25e6,
      longContext: { above: 200_000, input: 1e7, output: 5e7 },
    },
  };
  expect(entryOf(draftOf(entry))).toEqual(entry);
  expect(entryOf({ ...draftOf(entry), cached: "" }).price).not.toHaveProperty("cachedInput");
  expect(entryOf({ ...draftOf(entry), input: "", output: "" })).not.toHaveProperty("price");
  expect(entryOf({ ...draftOf({ id: "x" }), input: "0", output: "0.075" }).price).toEqual({
    input: 0,
    output: 75_000,
  });
  expect(halfPriced({ ...draftOf({ id: "x" }), input: "1" })).toBe(true);
  expect(halfPriced(draftOf({ id: "x" }))).toBe(false);
});
test("agent options survive being text, and a line that is none is refused", () => {
  const options = { effort: "high", fast: true, url: "a=b" };
  expect(optionsOf(optionsText(options))).toEqual(options);
  expect(() => optionsOf("effort")).toThrow();
});

const totals = { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 2 };
const report = (groups: { key: string; costMicroUsd: number | null }[]) => ({
  from: "2026-02-27",
  to: "2026-03-02",
  group: "day" as const,
  groups: groups.map((g) => ({
    ...totals,
    calls: 1,
    unpriced: 1,
    estimated: 0,
    label: null,
    ...g,
  })),
  total: { ...totals, costMicroUsd: null, calls: 1, unpriced: 1, estimated: 0 },
});
test("every day of a range is there, and an unknown cost is never zero", () => {
  const days = everyDay(report([{ key: "2026-03-01", costMicroUsd: null }]));
  expect(days.map((d) => d.day)).toEqual(["2026-02-27", "2026-02-28", "2026-03-01", "2026-03-02"]);
  expect(days.map((d) => measured(d, "cost"))).toEqual([0, 0, null, 0]);
  expect(measured(days[2]!, "tokens")).toBe(12);
  expect(cost(null)).not.toBe(cost(0));
  expect(cost(1)).not.toBe(cost(0));
  expect(lastDays(7, Date.parse("2026-03-02T23:59:00Z"))).toEqual({
    from: "2026-02-24",
    to: "2026-03-02",
  });
});
test("the scale always reaches the highest value in at most four steps", () => {
  for (const highest of [1, 3, 9.99, 10, 11, 480_000, 28_400_000, 1e12]) {
    const all = ticks(highest);
    expect(all.length, String(highest)).toBeLessThanOrEqual(4);
    expect(all.at(-1), String(highest)).toBeGreaterThanOrEqual(highest);
  }
  expect(ticks(0)).toEqual([]);
});

test("a day filter covers the whole day of the person's own time zone", () => {
  const { from, to, ...rest } = auditQuery({ from: "2026-12-22", to: "2026-12-22", action: " " });
  expect(rest).toEqual({ reads: "false" });
  expect(new Date(from!).getHours()).toBe(0);
  expect(Date.parse(to!) - Date.parse(from!)).toBe(86_400_000 - 1);
  expect(auditQuery({ from: "not a day", reads: true })).toEqual({});
});
test("the audit log leaves out reads until somebody asks for them", () => {
  expect(auditQuery({})).toEqual({ reads: "false" });
  expect(auditQuery({ reads: true })).toEqual({});
  expect(auditQuery({ action: "diff.read" })).toEqual({ action: "diff.read" });
});
test("a schedule nobody has words for is shown as it is", () => {
  for (const cron of ["*/15 * * * *", "0 9 * 1 1", "61 9 * * *", "0 9 1,15 * *"])
    expect(describeCron(cron)).toBe(cron);
  expect(new Set(presets.map((p) => describeCron(p.cron))).size).toBe(presets.length);
  expect(describeCron("5 14 * * 3")).not.toBe(describeCron("5 14 * * 4"));
});

test("the console serves the notices as they are written", () => {
  const text = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  expect(text("../../public/notices.txt")).toBe(text("../../../docs/notices.md"));
});
