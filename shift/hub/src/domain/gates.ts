import type { ChangeState, ProjectPolicy } from "@lictory/shift-contracts";

// What stands between a pull request and its merge. Pure, so people, Autopilot and tests read the
// same answer. Only evidence about the current head commit counts.

export type Evidence = {
  headSha: string;
  kind: "check" | "review" | "agent_review" | "approval";
  name: string;
  conclusion: "pending" | "success" | "failure" | "neutral";
  userId: string | null;
  at: Date;
};
export type GateInput = {
  state: ChangeState;
  headSha: string | null;
  files: readonly string[];
  evidence: readonly Evidence[];
  policy: ProjectPolicy;
};
export type Gates = {
  checks: "none" | "pending" | "passed" | "failed";
  review: "none" | "approved" | "changes_requested";
  failedChecks: string[];
  /** Empty: a person may merge. */
  blockers: string[];
  /** Empty: Autopilot may merge by itself. Always contains `blockers`. */
  autopilotBlockers: string[];
};

/** `*` stays within a folder, `**` crosses folders. */
export function matchesPath(pattern: string, path: string): boolean {
  const source = pattern
    .split(/(\*\*\/|\*\*|\*|\?)/)
    .map((part) =>
      part === "**/"
        ? "(?:.*/)?"
        : part === "**"
          ? ".*"
          : part === "*"
            ? "[^/]*"
            : part === "?"
              ? "[^/]"
              : part.replace(/[.+^${}()|[\]\\]/g, "\\$&"),
    )
    .join("");
  return new RegExp(`^${source}$`).test(path);
}

export function gates({ state, headSha, files, evidence, policy }: GateInput): Gates {
  const newest = new Map<string, Evidence>();
  for (const e of evidence
    .filter((e) => e.headSha === headSha)
    .toSorted((a, b) => a.at.getTime() - b.at.getTime()))
    newest.set(`${e.kind}:${e.name}`, e);
  const of = (...kinds: Evidence["kind"][]) =>
    [...newest.values()].filter((e) => kinds.includes(e.kind));

  const checks = of("check");
  const missing = policy.requiredChecks.filter((name) => !checks.some((c) => c.name === name));
  const failedChecks = checks.filter((c) => c.conclusion === "failure").map((c) => c.name);
  const pending = checks.some((c) => c.conclusion === "pending") || missing.length > 0;
  // A required check that was skipped or ended neutral proved nothing.
  const unproven = checks
    .filter((c) => policy.requiredChecks.includes(c.name) && c.conclusion === "neutral")
    .map((c) => c.name);

  const people = of("review", "approval");
  const objections = people.filter((r) => r.conclusion === "failure");
  const approved = people.some((r) => r.conclusion === "success");
  const agent = of("agent_review")[0];
  const guarded = files.filter((f) => policy.protectedPaths.some((p) => matchesPath(p, f)));

  const blockers: string[] = [];
  if (state !== "open" || !headSha) blockers.push("There is no open pull request.");
  if (failedChecks.length) blockers.push(`Failed: ${failedChecks.join(", ")}.`);
  if (missing.length) blockers.push(`Not reported yet: ${missing.join(", ")}.`);
  else if (pending) blockers.push("Checks are still running.");
  if (unproven.length) blockers.push(`Skipped but required: ${unproven.join(", ")}.`);
  if (objections.length)
    blockers.push(`Changes requested by ${objections.map((r) => r.name).join(", ")}.`);
  if (policy.requireHumanReview && !approved) blockers.push("Needs a person's approval.");
  if (policy.reviewProfileId && agent?.conclusion !== "success")
    blockers.push(
      agent?.conclusion === "failure"
        ? "The reviewing agent asks for changes."
        : "Waiting for the reviewing agent.",
    );

  const autopilotBlockers = [...blockers];
  // Autopilot rests on proof, so a project that proves nothing is never merged automatically.
  if (!policy.requiredChecks.length)
    autopilotBlockers.push("Autopilot needs at least one required check.");
  if (guarded.length && !approved)
    autopilotBlockers.push(
      `Protected files need a person: ${guarded.slice(0, 3).join(", ")}${guarded.length > 3 ? ` and ${guarded.length - 3} more` : ""}.`,
    );

  return {
    checks: failedChecks.length
      ? "failed"
      : !checks.length && !missing.length
        ? "none"
        : pending
          ? "pending"
          : "passed",
    review: objections.length ? "changes_requested" : approved ? "approved" : "none",
    failedChecks,
    blockers,
    autopilotBlockers,
  };
}
