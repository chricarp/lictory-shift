import { stripVTControlCharacters, styleText } from "node:util";
import type { JobEventView, JobView } from "@lictory/shift-contracts/api";

/** Agents and issues write what we print, so it must not steer the terminal. */
export const plain = (text: string) =>
  // oxlint-disable-next-line no-control-regex
  stripVTControlCharacters(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

export function table(rows: string[][]): string {
  const clean = rows.map((row) => row.map(plain));
  const widths = clean[0]?.map((_, i) => Math.max(...clean.map((row) => row[i]!.length))) ?? [];
  return clean
    .map((row) =>
      row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!))).join("  "),
    )
    .join("\n");
}

export const jobRow = (job: JobView) => [
  job.name,
  job.openRequests ? "needs answer" : job.state,
  job.change.number
    ? `#${job.change.number} ${job.change.state}`
    : job.change.state === "none"
      ? ""
      : job.change.state,
  job.title,
  job.reason ?? job.cause ?? job.change.problem ?? "",
];

const dim = (text: string) => styleText("dim", text);
/** One log entry as text, or null for what only the console shows. */
export function eventText({ type, data }: JobEventView): string | null {
  if (data.partial) return null;
  const d = data as Record<string, string | undefined>;
  const at = (value: string | undefined) => plain(value ?? "");
  switch (type) {
    case "message":
      return `\n${at(d.text)}\n`;
    case "person_message":
      return `\n${styleText("bold", at((data.by as { name: string }).name))}: ${at(d.text)}\n`;
    case "command":
      return data.status === "running"
        ? null
        : dim(`$ ${at(d.command)}${data.exitCode ? ` (exit ${data.exitCode})` : ""}`);
    case "tool":
      return data.status === "running" ? null : dim(`· ${at(d.name)}`);
    case "file":
      return dim(`+ ${at(d.name)}`);
    case "file_change":
      if (d.failed !== undefined)
        return dim(
          `± ${(data.files as { path: string }[]).map((f) => plain(f.path)).join(", ")} (failed)`,
        );
      return dim(
        (data.files as { path: string; additions?: number; deletions?: number }[])
          .map(
            (f) =>
              `± ${plain(f.path)}${f.additions === undefined ? "" : ` +${f.additions} −${f.deletions ?? 0}`}`,
          )
          .join("\n"),
      );
    case "request":
      return styleText("yellow", `? ${at(d.title)}`);
    case "error":
      return styleText("red", at(d.message));
    case "state":
      return dim(`— ${data.to}${d.reason ? `: ${at(d.reason)}` : ""}`);
    case "lost":
      return styleText("yellow", `— ${at(d.machine)} stopped responding`);
    case "assigned":
      return dim(`— on ${at(d.machine)}`);
    default:
      return null;
  }
}
