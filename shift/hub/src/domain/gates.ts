import type { ChangeState, ProjectPolicy } from "@lictory/shift-contracts";

// What stands between a pull request and its merge. Pure, so people, Shift and tests read the
// same answer. Only evidence about the current head commit counts.

export type Evidence = {
  headSha: string;
  kind: "check" | "review" | "agent_review" | "approval";
  name: string;
  conclusion: "pending" | "success" | "failure" | "neutral";
  userId: string | null;
  tolerated?: boolean;
  at: Date;
};
export type GateInput = {
  state: ChangeState;
  headSha: string | null;
  files: readonly string[];
  evidence: readonly Evidence[];
  policy: ProjectPolicy;
  /** Patterns of what decides what setup runs, where setup has secrets of its own. */
  setup?: readonly string[] | undefined;
};
export type Gates = {
  checks: "none" | "pending" | "passed" | "failed";
  review: "none" | "approved" | "changes_requested";
  waiting: boolean;
  failedChecks: string[];
  missingChecks: string[];
  warnings: string[];
  /** Those of `blockers` that only people can settle, whatever an agent does. */
  theirs: string[];
  /** Empty: a person may merge. */
  blockers: string[];
  /** Empty: Shift may merge by itself. Always contains `blockers`. */
  automaticBlockers: string[];
};

/** `*` stays within a folder, `**` crosses folders. */
export function matchesPath(pattern: string, path: string): boolean {
  // Track reachable offsets instead of backtracking through a pattern supplied by a project.
  const [prefix = "", ...parts] = pattern.split(/(\*\*\/|\*\*|\*|\?)/);
  if (!path.startsWith(prefix)) return false;
  if (!parts.length) return prefix === path;
  // Most patterns end here, and a list of changes asks this very often.
  if (parts.some((part) => part && !/[*?]/.test(part) && !path.includes(part))) return false;
  let offsets = new Set([prefix.length]);
  for (const part of parts) {
    if (!part) continue;
    const next = new Set<number>();
    if (part === "**" || part === "**/") {
      let start = path.length;
      for (const i of offsets) {
        next.add(i);
        start = Math.min(i, start);
      }
      for (let i = start; i < path.length; i++)
        if (part === "**" || path[i] === "/") next.add(i + 1);
    } else if (part === "*") {
      for (let i of offsets) {
        while (!next.has(i)) {
          next.add(i);
          if (i === path.length || path[i] === "/") break;
          i++;
        }
      }
    } else {
      for (const i of offsets) {
        if (part === "?" ? i < path.length && path[i] !== "/" : path.startsWith(part, i))
          next.add(i + part.length);
      }
    }
    if (!next.size) return false;
    offsets = next;
  }
  return offsets.has(path.length);
}

export function gates({ state, headSha, files, evidence, policy, setup = [] }: GateInput): Gates {
  const newest = new Map<string, Evidence>();
  for (const e of evidence
    .filter((e) => e.headSha === headSha)
    .toSorted((a, b) => a.at.getTime() - b.at.getTime()))
    newest.set(`${e.kind}:${e.name}`, e);
  const of = (...kinds: Evidence["kind"][]) =>
    [...newest.values()].filter((e) => kinds.includes(e.kind));

  const required = (e: Evidence) =>
    policy.requiredChecks.length ? policy.requiredChecks.includes(e.name) : !e.tolerated;
  const checks = of("check").filter(required);
  const warnings = of("check")
    .filter((e) => !required(e) && e.conclusion !== "success")
    .map((e) => `Optional check ${e.name}: ${e.conclusion}.`);
  const missing = policy.requiredChecks.filter((name) => !checks.some((c) => c.name === name));
  const failedChecks = checks.filter((c) => c.conclusion === "failure").map((c) => c.name);
  const pending = checks.some((c) => c.conclusion === "pending") || missing.length > 0;
  // A required check that was skipped or ended neutral proved nothing.
  const unproven = checks.filter((c) => c.conclusion === "neutral").map((c) => c.name);

  const people = of("review", "approval");
  const objections = people.filter((r) => r.conclusion === "failure");
  const waiting = people.filter((r) => r.conclusion === "pending");
  const approved = people.some((r) => r.conclusion === "success");
  const agent = of("agent_review").find((e) => e.name === policy.reviewAgentId);
  const within = (patterns: readonly string[]) =>
    files.filter((f) => patterns.some((p) => matchesPath(p, f)));
  const some = (paths: string[]) =>
    `${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ` and ${paths.length - 3} more` : ""}`;
  const guarded = within(policy.protectedPaths);
  const prepares = within(setup).filter((f) => !guarded.includes(f));

  const blockers: string[] = [];
  if (state !== "open" || !headSha) blockers.push("There is no open pull request.");
  if (failedChecks.length) blockers.push(`Failed: ${failedChecks.join(", ")}.`);
  if (missing.length) blockers.push(`Not reported yet: ${missing.join(", ")}.`);
  else if (pending) blockers.push("Checks are still running.");
  if (unproven.length) blockers.push(`Not proved: ${unproven.join(", ")}.`);
  if (objections.length)
    blockers.push(`Changes requested by ${objections.map((r) => r.name).join(", ")}.`);
  const theirs: string[] = [];
  if (waiting.length)
    theirs.push(
      `Changes requested on an earlier commit by ${waiting.map((r) => r.name).join(", ")}. Ask for another look.`,
    );
  const approval =
    policy.mergeBy === "shift" || approved
      ? null
      : policy.mergeBy === "second"
        ? "Needs approval from someone who did not start or steer this job."
        : "Needs a person's approval.";
  if (approval) theirs.push(approval);
  blockers.push(...theirs);
  if (policy.reviewAgentId && agent?.conclusion !== "success")
    blockers.push(
      agent?.conclusion === "failure"
        ? "The reviewing agent asks for changes."
        : agent?.conclusion === "neutral"
          ? "No valid verdict. Run the review again or override it with a reason."
          : "Waiting for the reviewing agent.",
    );

  const automaticBlockers = [...blockers];
  // Shift rests on proof, so a project that proves nothing is never merged automatically.
  if (!policy.requiredChecks.length)
    automaticBlockers.push("Shift needs at least one required check.");
  if (guarded.length && !approved)
    automaticBlockers.push(`Protected files need a person: ${some(guarded)}.`);
  if (prepares.length && !approved)
    automaticBlockers.push(
      `Setup has secrets, so what it may run needs a person: ${some(prepares)}.`,
    );

  return {
    checks: failedChecks.length
      ? "failed"
      : !checks.length && !missing.length
        ? "none"
        : pending || unproven.length > 0
          ? "pending"
          : "passed",
    review:
      objections.length || waiting.length ? "changes_requested" : approved ? "approved" : "none",
    waiting:
      !failedChecks.length &&
      !unproven.length &&
      !objections.length &&
      !waiting.length &&
      (pending || (!!policy.reviewAgentId && (!agent || agent.conclusion === "pending"))),
    failedChecks,
    missingChecks: missing,
    warnings,
    theirs,
    blockers,
    automaticBlockers,
  };
}
