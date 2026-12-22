import type { JobRow } from "./jobs.ts";
import type { ProjectRow } from "./access.ts";

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}\n…` : text);

/** The complete first message of an attempt. Each attempt starts a new conversation, so it carries what earlier ones were told. */
export function firstPrompt(input: {
  project: Pick<ProjectRow, "name" | "instructions">;
  job: Pick<
    JobRow,
    | "title"
    | "task"
    | "branch"
    | "baseBranch"
    | "nextReason"
    | "handoff"
    | "summary"
    | "interactive"
    | "checkpointRef"
    | "generation"
    | "sourceKind"
    | "sourceKey"
  >;
  messages: { text: string; from: string }[];
}): string {
  const { project, job, messages } = input;
  const earlier = {
    start: null,
    retry: job.handoff && `An earlier attempt failed:\n${cut(job.handoff, 2000)}`,
    recovery: `An earlier attempt stopped when its machine did. ${job.checkpointRef ? "This branch holds its work up to the last checkpoint: review it, then continue." : "Nothing of it was saved."}`,
    follow_up:
      job.handoff && `Your work on this branch was sent back:\n${cut(job.handoff, 20_000)}`,
    review: job.handoff,
    answer: null,
    publish: null,
  }[job.nextReason];
  return [
    project.instructions.trim() &&
      `<project_instructions>\n${project.instructions.trim()}\n</project_instructions>`,
    // An issue's title is its author's text. It is in the task, marked as data.
    `# ${job.sourceKind === "issue" ? `Issue #${job.sourceKey}` : job.title}\n\n${job.task}`,
    job.generation > 1 &&
      job.summary &&
      `<earlier_result>\n${cut(job.summary, 8000)}\n</earlier_result>`,
    messages.length > 0 &&
      `<messages>\n${cut(messages.map((m) => `${m.from}: ${m.text}`).join("\n\n"), 30_000)}\n</messages>`,
    earlier,
    `You are on branch ${job.branch}, based on ${job.baseBranch}. Commit your work here. Shift pushes the branch and opens the pull request, so do neither. End with a short summary of what changed and how you checked it.`,
  ]
    .filter(Boolean)
    .join("\n\n");
}
