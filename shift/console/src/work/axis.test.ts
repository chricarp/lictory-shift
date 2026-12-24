import { expect, test } from "vitest";
import type { Bar } from "@lictory/shift-contracts/band";
import { lately, ticks } from "./axis.ts";

const HOUR = 3600_000;
const to = new Date(2026, 10, 24, 9, 1).getTime();

const LABEL = 40;
test.each([160, 206, 320, 476, 600, 900, 1600])(
  "no hour touches the next one or Now on an axis of %i px",
  (width) => {
    for (const hours of [2, 4, 24, 168])
      for (let shift = 0; shift < 24; shift++) {
        const end = to + shift * HOUR;
        const all = ticks(end - hours * HOUR, end, width);
        const edges = [0, ...all.flatMap((t) => [t.x - LABEL / 2, t.x + LABEL / 2]), width - 26];
        expect(edges).toEqual(edges.toSorted((a, b) => a - b));
      }
  },
);
test("a wider axis shows more hours", () => {
  const n = (width: number) => ticks(to - 24 * HOUR, to, width).length;
  expect(n(206)).toBeGreaterThan(0);
  expect(n(900)).toBeGreaterThan(n(476));
});
test("a week names its days", () => {
  const days = ticks(to - 168 * HOUR, to, 900).map((t) => t.label);
  expect(new Set(days).size).toBe(days.length);
  expect(days.length).toBeGreaterThan(4);
});

test("a team's first runs fill the picture, and a busy day shows all of it", () => {
  const ago = (hours: number) => new Date(to - hours * HOUR).toISOString();
  const hours = (...starts: number[]) => {
    const bars = starts.map((h) => ({ from: ago(h) }) as Bar);
    return (to - Date.parse(lately({ from: ago(24), to: ago(0), bars }).from)) / HOUR;
  };
  expect(hours(0.1)).toBe(2);
  expect(hours(5, 1)).toBe(5.25);
  expect(hours(30, 1)).toBe(24);
});
