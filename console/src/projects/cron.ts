export const presets = [
  { cron: "0 9 * * 1-5", label: "Weekdays at 9:00" },
  { cron: "0 6 * * *", label: "Every day at 6:00" },
  { cron: "0 9 * * 1", label: "Mondays at 9:00" },
  { cron: "0 9 1 * *", label: "The 1st at 9:00" },
  { cron: "0 * * * *", label: "Every hour" },
] as const;

const days = [
  "Sundays",
  "Mondays",
  "Tuesdays",
  "Wednesdays",
  "Thursdays",
  "Fridays",
  "Saturdays",
  "Sundays",
];
/** Common patterns in words. Anything else stays the expression, which is never paraphrased wrongly. */
export function describeCron(cron: string): string {
  const known = presets.find((p) => p.cron === cron.trim());
  if (known) return known.label;
  const match = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-7])$/.exec(cron.trim().replace(/\s+/g, " "));
  if (!match || Number(match[1]) > 59 || Number(match[2]) > 23) return cron;
  const at = `at ${Number(match[2])}:${match[1]!.padStart(2, "0")}`;
  if (match[3] === "*") return `Every day ${at}`;
  return match[3] === "1-5" ? `Weekdays ${at}` : `${days[Number(match[3])]} ${at}`;
}
