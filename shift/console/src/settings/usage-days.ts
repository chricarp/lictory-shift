import type { UsageReport, UsageTotals } from "@lictory/shift-contracts/usage";

export type Measure = "cost" | "tokens";
export type Day = { day: string } & Pick<
  UsageTotals,
  "inputTokens" | "outputTokens" | "costMicroUsd" | "calls" | "unpriced"
>;
const DAY = 86_400_000;
export const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
/** The last `days` whole UTC days, today included: the days the hub counts in. */
export const lastDays = (days: number, now = Date.now()) => ({
  from: utcDay(now - (days - 1) * DAY),
  to: utcDay(now),
});

/** Every day of the report in order. The report leaves out days on which nothing happened. */
export function everyDay({ from, to, groups }: UsageReport): Day[] {
  const byDay = new Map(groups.map((g) => [g.key, g]));
  const days: Day[] = [];
  for (let at = Date.parse(from); at <= Date.parse(to); at += DAY) {
    const day = utcDay(at);
    const found = byDay.get(day);
    days.push({
      day,
      inputTokens: found?.inputTokens ?? 0,
      outputTokens: found?.outputTokens ?? 0,
      // Nothing happened, so it cost nothing. Null is only for calls whose price is unknown.
      costMicroUsd: found ? found.costMicroUsd : 0,
      calls: found?.calls ?? 0,
      unpriced: found?.unpriced ?? 0,
    });
  }
  return days;
}
export const measured = (
  of: Pick<UsageTotals, "inputTokens" | "outputTokens" | "costMicroUsd">,
  measure: Measure,
) => (measure === "cost" ? of.costMicroUsd : of.inputTokens + of.outputTokens);

/** Up to four round steps that reach the highest value. */
export function ticks(highest: number): number[] {
  if (highest <= 0) return [];
  const rough = highest / 4;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((n) => n * power).find((s) => highest / s <= 4)!;
  const all: number[] = [];
  for (let i = 1; (i - 1) * step < highest; i++) all.push(i * step);
  return all;
}
