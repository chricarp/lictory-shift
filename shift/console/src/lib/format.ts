import { sample } from "@lictory/shift-contracts/sample";

const units = [
  ["d", 86_400],
  ["h", 3600],
  ["m", 60],
] as const;

/** 45s, 3m, 2h 5m, 3d 4h. */
export function duration(ms: number): string {
  let seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const parts: string[] = [];
  for (const [name, size] of units) {
    const n = Math.floor(seconds / size);
    seconds -= n * size;
    if (n) parts.push(`${n}${name}`);
    else if (parts.length) break;
    if (parts.length === 2) break;
  }
  return parts.join(" ");
}
/** The same inside a sentence. */
export const since = (iso: string) => {
  const time = ago(iso);
  return time === "now" ? "just now" : /^\d+[a-z]$/.test(time) ? `${time} ago` : time;
};
export function ago(iso: string, now = Date.now()): string {
  const seconds = (now - Date.parse(iso)) / 1000;
  if (seconds < 45) return "now";
  for (const [name, size] of units)
    if (seconds >= size * (name === "m" ? 0.75 : 1)) {
      const n = Math.max(1, Math.round(seconds / size));
      if (name === "d" && n > 13)
        return new Date(iso).toLocaleDateString(undefined, {
          day: "numeric",
          month: "short",
          ...(new Date(iso).getFullYear() !== new Date(now).getFullYear() && { year: "numeric" }),
        });
      return `${n}${name}`;
    }
  return "now";
}
export const fullTime = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
export const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

/** When something that waits goes on. Nothing once that time is over: then it may be any moment. */
export const triesAgain = (until: string | null | undefined, now = Date.now()) =>
  until && Date.parse(until) > now ? ` Tries again at ${clock(until)}.` : "";

const short = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
export const compact = (n: number) => short.format(n);
export const count = (n: number) => (n < 10_000 ? n.toLocaleString("en") : compact(n));
/** An unknown price is said, never shown as zero. */
export function cost(micro: number | null): string {
  if (micro === null) return "Unknown";
  const dollars = micro / 1e6;
  if (dollars > 0 && dollars < 0.01) return "< $0.01";
  return dollars.toLocaleString("en-US", { style: "currency", currency: "USD" });
}
/** What is spent for sure. Calls without a price come on top. */
export const known = (spent: { costMicroUsd: number | null; unpriced: number }) =>
  cost(spent.costMicroUsd) + (spent.unpriced && spent.costMicroUsd !== null ? " known" : "");
export const gigabytes = (mb: number) =>
  `${(mb / 1024).toLocaleString("en", { maximumFractionDigits: mb < 10_240 ? 1 : 0 })} GB`;
export const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString("en")} ${n === 1 ? one : many}`;
export const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => [...word][0]!)
    .filter((_, i, all) => i === 0 || i === all.length - 1)
    .join("")
    .toUpperCase();

// Show controls that could reorder, erase or disguise a command or path. Keep line breaks.
export const visibleText = (value: string) =>
  value.replace(
    /[^\P{Cc}\n]|\p{Cf}|\p{Default_Ignorable_Code_Point}/gu,
    (char) => "⟦U+" + char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0") + "⟧",
  );
/** What a browser can open. The trial's sample is only there for the hub and its machine. */
export const webLink = (value: string | null) => {
  const url = value ? URL.parse(value) : null;
  return url &&
    (url.protocol === "https:" || url.protocol === "http:") &&
    !url.username &&
    !url.password &&
    url.origin !== sample.origin
    ? url.href
    : null;
};
