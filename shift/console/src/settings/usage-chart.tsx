import { useState, type KeyboardEvent, type PointerEvent } from "react";
import { cn } from "../lib/cn.ts";
import { compact, cost, count, plural } from "../lib/format.ts";
import { measured, ticks, type Day, type Measure } from "./usage-days.ts";

const dayName = (day: string, weekday = false) =>
  new Date(day).toLocaleDateString(undefined, {
    timeZone: "UTC",
    day: "numeric",
    month: "short",
    ...(weekday && { weekday: "short" }),
  });
export const amount = (value: number | null, measure: Measure) =>
  measure === "cost" ? cost(value) : `${count(value ?? 0)} tokens`;
const tick = (value: number, measure: Measure) =>
  measure === "tokens"
    ? compact(value)
    : value >= 1e9
      ? `$${compact(value / 1e6)}`
      : `$${(value / 1e6).toLocaleString("en-US", { maximumFractionDigits: 3, ...(value % 1e6 && { minimumFractionDigits: 2 }) })}`;

/** One column per day. The table under it says the same in words. */
export function UsageChart({ days, measure }: { days: readonly Day[]; measure: Measure }) {
  const [at, setAt] = useState<number | null>(null);
  const highest = Math.max(0, ...days.map((d) => measured(d, measure) ?? 0));
  const lines = ticks(highest);
  const top = lines.at(-1) ?? 1;
  const every = Math.ceil(days.length / 5);
  const shown = at === null ? undefined : days[at];
  const point = (event: PointerEvent<HTMLElement>) => {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    const i = Math.floor(((event.clientX - left) / width) * days.length);
    setAt(Math.min(days.length - 1, Math.max(0, i)));
  };
  const move = (event: KeyboardEvent) => {
    const now = at ?? days.length - 1;
    const next = {
      ArrowLeft: now - 1,
      ArrowRight: now + 1,
      Home: 0,
      End: days.length - 1,
    }[event.key];
    if (next === undefined) {
      if (event.key === "Escape") setAt(null);
      return;
    }
    event.preventDefault();
    setAt(Math.min(days.length - 1, Math.max(0, next)));
  };
  const words = shown && [
    dayName(shown.day, true),
    amount(measured(shown, measure), measure),
    plural(shown.calls, "call"),
    ...(shown.unpriced && measure === "cost" ? [`${shown.unpriced} without a price`] : []),
  ];
  const middle = at === null ? 0 : ((at + 0.5) / days.length) * 100;
  return (
    <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 text-[0.6875rem] leading-4 text-muted-foreground tabular-nums">
      <div className="relative h-44 min-w-9 text-right" aria-hidden>
        {[0, ...lines].map((value) => (
          <span
            key={value}
            className="block not-first:absolute first:invisible right-0"
            style={{ bottom: `calc(${(value / top) * 100}% - 0.5rem)` }}
          >
            {tick(value, measure)}
          </span>
        ))}
        {/* Keeps the column as wide as its widest label. */}
        <span className="invisible block">{tick(top, measure)}</span>
      </div>
      <div
        role="group"
        tabIndex={0}
        aria-label={`${measure === "cost" ? "Cost" : "Tokens"} per day. Left and right arrow keys read each day.`}
        className="relative h-44 rounded-sm"
        onPointerMove={point}
        onPointerDown={point}
        onPointerLeave={(e) => e.pointerType === "mouse" && setAt(null)}
        onFocus={(e) => e.currentTarget.matches(":focus-visible") && setAt(days.length - 1)}
        onBlur={() => setAt(null)}
        onKeyDown={move}
      >
        {[0, ...lines].map((value) => (
          <span
            key={value}
            aria-hidden
            className={cn("absolute inset-x-0 h-px", value ? "bg-border" : "bg-input/60")}
            style={{ bottom: `${(value / top) * 100}%` }}
          />
        ))}
        <div className="absolute inset-0 flex" aria-hidden>
          {days.map((d, i) => {
            const value = measured(d, measure);
            return (
              <span
                key={d.day}
                className={cn(
                  "flex min-w-0 flex-1 items-end justify-center px-px",
                  i === at && "bg-accent",
                )}
              >
                {value !== null && value > 0 && (
                  <span
                    className="w-full max-w-6 rounded-t-sm bg-ring"
                    style={{ height: `max(2px, ${(value / top) * 100}%)` }}
                  />
                )}
              </span>
            );
          })}
        </div>
        {words && (
          <div
            className="pointer-events-none absolute -top-2 z-10 w-max rounded-md bg-popover px-2.5 py-1.5 text-xs text-foreground shadow-panel"
            style={{ left: `${middle}%`, translate: `-${middle}% 0` }}
          >
            <p className="font-semibold">{words[1]}</p>
            <p className="text-muted-foreground">{words[0]}</p>
            {words.slice(2).map((w) => (
              <p key={w} className="text-muted-foreground">
                {w}
              </p>
            ))}
          </div>
        )}
        <p role="status" className="sr-only">
          {words?.join(", ")}
        </p>
      </div>
      <div className="col-start-2 flex pt-1" aria-hidden>
        {days.map((d, i) => (
          <span key={d.day} className="relative h-6 min-w-0 flex-1">
            {measure === "cost" && d.unpriced > 0 && (
              <span className="absolute top-0 left-1/2 size-1.5 -translate-x-1/2 rounded-full border border-warning" />
            )}
            {(days.length - 1 - i) % every === 0 && (
              <span className="absolute top-2 left-1/2 -translate-x-1/2 whitespace-nowrap">
                {dayName(d.day)}
              </span>
            )}
          </span>
        ))}
      </div>
    </div>
  );
}
