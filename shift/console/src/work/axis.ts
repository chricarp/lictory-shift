import type { Band } from "@lictory/shift-contracts/band";
import { clock } from "../lib/format.ts";

const HOUR = 3600_000;
const STEPS = [1, 2, 4, 6, 12, 24];
/** Two hours closer together than this read as one word. */
const APART = 80;
/** Half of the widest label, and what "Now" takes at the right end. */
const HALF = 22;
const NOW = 32;

/** "8 AM" for a person with a 12-hour clock, "08:00" for the others. */
const hourOf = (at: Date) => {
  const short = new Intl.DateTimeFormat(undefined, { hour: "numeric" });
  return short.resolvedOptions().hour12 ? short.format(at) : clock(at.toISOString());
};
const dayOf = (at: Date) => at.toLocaleDateString(undefined, { weekday: "short" });

/** The full hours that have room on an axis of this many pixels, at the reader's own clock. */
export function ticks(from: number, to: number, width: number) {
  const px = width / (to - from);
  const every = STEPS.find((h) => h * HOUR * px >= APART) ?? 24;
  const days = Math.ceil(APART / (24 * HOUR * px));
  let midnights = 0;
  const at = new Date(from);
  at.setMinutes(0, 0, 0);
  const found: { x: number; label: string }[] = [];
  for (; at.getTime() <= to; at.setHours(at.getHours() + 1)) {
    const x = (at.getTime() - from) * px;
    if (at.getHours() % every || (every === 24 && midnights++ % days)) continue;
    if (x >= HALF && x <= width - NOW - HALF)
      found.push({ x, label: every === 24 ? dayOf(at) : hourOf(at) });
  }
  return found;
}

/** With few runs the picture begins at the first one, but shows at least this. */
const LEAST = 2 * HOUR;
/** The last day, or what of it has runs. */
export function lately<B extends Pick<Band, "from" | "to" | "bars">>(band: B): B {
  const first = Math.min(...band.bars.map((b) => Date.parse(b.from))) - HOUR / 4;
  const from = Math.min(first, Date.parse(band.to) - LEAST);
  return { ...band, from: new Date(Math.max(Date.parse(band.from), from)).toISOString() };
}
