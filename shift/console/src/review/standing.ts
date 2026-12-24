import { changeMachine, isPublished, jobMachine } from "@lictory/shift-contracts";
import type { JobDetail, JobView } from "@lictory/shift-contracts/api";
import { clock } from "../lib/format.ts";
import { jobStateLabel, jobStateTone, type Tone } from "../lib/labels.ts";

// Where a job stands, in one status, one sentence and the one thing to do next. The hub decided
// what is possible: this only words it.

export type Status = { label: string; tone: Tone };
type Change = JobView["change"];

/** The outcome of a change, or null while there is none. */
export function changeStatus({
  change,
  authority,
}: Pick<JobView, "change" | "authority">): Status | null {
  switch (change.state) {
    case "none":
      return null;
    case "pushed":
      if (!change.problem && change.publishedHeadSha !== null)
        return { label: "Branch pushed", tone: "neutral" };
      // The work is only here: nobody could push it, or there is nowhere to push it to.
      return change.problem || authority === "lictory" || change.readiness.state !== "unsupported"
        ? { label: "Not published", tone: "attention" }
        : { label: "Patch ready", tone: "success" };
    case "merging":
      return { label: "Merging", tone: "info" };
    case "merged":
      return { label: "Merged", tone: "merged" };
    case "closed":
      return { label: "Closed", tone: "neutral" };
    case "open":
      if (change.checks === "failed") return { label: "Checks failed", tone: "danger" };
      if (change.review === "changes_requested")
        return { label: "Changes requested", tone: "danger" };
      if (change.problem) return { label: "Merge issue", tone: "danger" };
      if (change.checks === "pending") return { label: "Checks pending", tone: "neutral" };
      if (!change.blockers.length) {
        const open = openOf({ change }).length;
        return open
          ? { label: `${open} open`, tone: "attention" }
          : { label: "Ready to merge", tone: "success" };
      }
      if (change.review === "none") return { label: "Needs review", tone: "attention" };
      return { label: "Blocked", tone: "neutral" };
  }
}
export const checkedWords: Record<Change["checks"], string> = {
  none: "Not checked",
  pending: "Optional checks still run",
  passed: "Checks passed",
  failed: "Optional checks failed",
};
/** What a person who merges now accepts. Silence counts: nothing checked or read is open too. */
export const openOf = ({ change }: Pick<JobView, "change">) => [
  ...(change.problem ? [change.problem] : []),
  ...change.blockers,
  ...(change.checks === "none" && !change.missingChecks?.length
    ? ["No check on this commit."]
    : []),
  ...(change.review === "none" && !change.blockers.length ? ["Nobody reviewed this commit."] : []),
  ...(change.warnings ?? []),
];
/** Nothing required, nothing said against it, and nobody but the agent looked. */
export const isUnchecked = ({ change }: JobDetail) =>
  (change.state === "pushed" || change.state === "open") &&
  change.checks === "none" &&
  change.review === "none" &&
  !change.evidence?.length &&
  !change.missingChecks?.length &&
  !change.blockers.length &&
  !change.problem &&
  !change.warnings?.length;
const SHOWN = 3;
/** Whether something the agent ran does not speak for this commit. */
export const ranBadly = ({ change }: JobDetail) =>
  change.agentRuns?.some((r) => r.result !== "passed" || r.beforeLastEdit) ?? false;
export function checkedBy(job: JobDetail) {
  const ran = job.change.agentRuns?.map((r) => r.command.split("\n")[0]!) ?? [];
  if (!ran.length) return "Nobody checked this";
  if (ranBadly(job)) return "Checked only by the agent";
  const more = ran.length - SHOWN;
  return `Checked only by the agent: ${ran.slice(0, SHOWN).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}
/** One status per job: while it runs, how it runs; after that, what became of its change. */
export function statusOf(job: JobView): Status {
  if (job.openRequests > 0) return { label: "Needs an answer", tone: "attention" };
  if (job.state === "running" && job.wait) return { label: "Waiting", tone: "neutral" };
  if (job.state === "completed") {
    const change = changeStatus(job);
    if (change) return change;
    // A review never changes anything.
    if (job.source.kind !== "review") return { label: job.reason ?? "No changes", tone: "neutral" };
  }
  return { label: jobStateLabel[job.state], tone: jobStateTone[job.state] };
}

export function waitText(job: JobView) {
  const wait = job.wait;
  if (!wait || job.state !== "running" || !wait.since) return wait?.text;
  const unavailable = wait.text.match(/^(.+) is not answering(?: \(\d+\))?\.$/);
  return unavailable
    ? `Waiting for ${unavailable[1]} since ${clock(wait.since)}.`
    : `${wait.text} Waiting since ${clock(wait.since)}.`;
}

export type Action =
  | "answer"
  | "resume"
  | "retry"
  | "publish"
  | "finish"
  | "merge"
  | "approve"
  | "sendBack"
  | "review"
  | "source"
  | "take";
export type Standing = { text: string; action: Action | null; second: Action | null };

const short = (sha: string | null) => sha?.slice(0, 7) ?? "";
const sentence = (text: string) =>
  /[.!?…]$|^$/.test(text.trim()) ? text.trim() : `${text.trim()}.`;

export function standingOf(
  job: JobDetail,
  { hosted, mayMerge }: { hosted: boolean; mayMerge: boolean },
): Standing {
  const has = (step: JobDetail["steps"][number] | "followUp") =>
    step === "followUp" ? job.actions.includes(step) : job.steps.includes(step);
  const say = (text: string, action: Action | null = null, second: Action | null = null) => ({
    text: sentence(text),
    action,
    second,
  });
  const { change } = job;
  const last = job.attempts.at(-1);

  // Its people answer there, and nowhere else.
  const source = job.authority === "lictory" && job.source.url ? "source" : null;
  if (job.openRequests > 0 && job.authority === "lictory")
    return say("Waits for an answer in Lictory", source);
  if (job.openRequests > 0)
    return say(
      job.openRequests > 1 ? `The agent asks ${job.openRequests} things` : "The agent asks you",
      "answer",
    );
  if (jobMachine.allows(job.state, "resume"))
    return say(job.wait?.text ?? "On hold", has("resume") ? "resume" : null);
  if (job.wait) return say(waitText(job)!, has("finish") ? "finish" : source);
  if (jobMachine.allows(job.state, "cancel")) return say("");
  if (jobMachine.allows(job.state, "retry")) {
    const what = job.error ?? job.reason ?? (job.state === "canceled" ? "Canceled" : "It failed");
    return say(what, has("retry") ? "retry" : null, has("publish") ? "publish" : null);
  }

  if (job.authority === "lictory") return say("Lictory decides about this change", source);
  if (has("publish"))
    return say(
      change.problem ?? "The code host does not have the newest work",
      "publish",
      has("followUp") ? "sendBack" : null,
    );
  if (last && !isPublished(last.publication) && last.publication === "emptied")
    return say("The agent took its change back. Nothing is left to merge");

  // The last run answered and changed nothing: the change is still the one from before.
  const still =
    last?.publication === "unchanged" && job.attempts.length > 1
      ? `No new commit, still ${short(change.headSha)}. `
      : "";
  if (change.state === "none")
    // A repair says why nothing had to change.
    return say(job.reason && job.reason !== "No changes" ? job.reason : "Finished without changes");
  if (change.state === "merged")
    return say(
      `Merged into ${job.baseBranch}${change.mergedSha ? ` as ${short(change.mergedSha)}` : ""}`,
    );
  if (change.state === "merging") return say(`Merging ${short(change.headSha)}`);
  if (change.state === "closed") return say("The pull request was closed without a merge");
  if (change.state === "pushed" && !change.problem)
    return hosted
      ? say(still + "Opening the pull request", "review")
      : // Nothing here can merge it: whoever decides takes it with them.
        say(still + checkedBy(job), "review", "take");
  if (change.state === "pushed")
    return say(still + change.problem, has("followUp") ? "sendBack" : "review");

  const may = (decision: string) => change.decisions?.includes(decision as never) ?? false;
  const red = change.checks === "failed" || change.review === "changes_requested";
  if (red || change.problem)
    return say(
      still + (red ? change.blockers.join(" ") || change.problem! : change.problem!),
      has("followUp") ? "sendBack" : "review",
      may("merge") ? "merge" : null,
    );
  if (may("merge") && isUnchecked(job)) return say(still + checkedBy(job), "merge");
  if (may("merge")) {
    const checked = checkedWords[change.checks];
    const reviewed = change.review === "approved" ? "approved" : "not reviewed";
    return say(
      [
        `${still}${checked}, ${reviewed} on ${short(change.headSha)}.`,
        ...(change.warnings ?? []).map(sentence),
      ].join(" "),
      "merge",
    );
  }
  const text = still + [...change.blockers, ...(change.warnings ?? [])].map(sentence).join(" ");
  if (may("approve") && change.review === "none") return say(text, "approve");
  const who =
    mayMerge || !changeMachine.allows(change.state, "requestMerge") ? "" : " A maintainer decides.";
  return say(text.trim() ? sentence(text) + who : "Waiting for the code host", "review");
}
