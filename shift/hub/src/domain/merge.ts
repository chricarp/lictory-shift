import { organizationRules } from "./settings.ts";
import {
  applyFloor,
  organizationRoles,
  implicitProjectRole,
  projectGrants,
  projectRoles,
  changeMachine,
  jobMachine,
  type OrganizationRole,
} from "@lictory/shift-contracts";
import type { ChangeDecision, JobView } from "@lictory/shift-contracts/api";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { member } from "../db/auth-schema.ts";
import type { Executor } from "../db/client.ts";
import { evidence, jobInput, project, projectMember } from "../db/schema.ts";
import { projectCapabilitiesOf, type Principal } from "./access.ts";
import type { Context } from "./changes.ts";
import { gates } from "./gates.ts";
import { guardedSetups } from "./setup-paths.ts";
import { unpublished } from "./work.ts";

type Fact = typeof evidence.$inferSelect;
export const CHECKING = "The host is checking for conflicts.";
export const DRAFT = "Mark the pull request ready for review on the host.";

// One batch per page. A decision takes the same snapshot under the project and job locks.
export async function mergeFacts(db: Executor, org: string, rows: Context[], lock = false) {
  const heads = rows.filter(({ c }) => c.headSha);
  const proof = new Map<string, Fact[]>();
  const authors = new Map<string, Set<string>>();
  const mergers = new Map<string, Set<string>>();
  if (heads.length) {
    const projects = [...new Set(heads.map(({ p }) => p.id))];
    // Avoid sending every member once per project to the hub. Recheck actual grants below.
    const possible = organizationRoles.filter((role) => {
      const implicit = implicitProjectRole[role];
      return implicit && projectGrants[implicit].includes("mergeChange");
    });
    const direct = projectRoles.filter((role) => projectGrants[role].includes("mergeChange"));
    const query = db
      .select({
        id: project.id,
        visibility: project.visibility,
        userId: member.userId,
        role: member.role,
        memberRole: projectMember.role,
      })
      .from(project)
      .innerJoin(member, eq(member.organizationId, project.organizationId))
      .leftJoin(
        projectMember,
        and(eq(projectMember.projectId, project.id), eq(projectMember.userId, member.userId)),
      )
      .where(
        and(
          eq(project.organizationId, org),
          inArray(project.id, projects),
          or(inArray(member.role, possible), inArray(projectMember.role, direct)),
        ),
      );
    for (const row of await (lock ? query.for("share", { of: member }) : query)) {
      const person = {
        kind: "person" as const,
        organizationId: org,
        userId: row.userId,
        role: row.role as OrganizationRole,
        name: "",
        token: null,
      };
      if (projectCapabilitiesOf(person, row.id, row).includes("mergeChange")) {
        if (!mergers.has(row.id)) mergers.set(row.id, new Set());
        mergers.get(row.id)!.add(row.userId);
      }
    }
    // A single set of (job, head) pairs keeps the query plan small even
    // when an inbox counts hundreds of open changes.
    const pairs = JSON.stringify(Object.fromEntries(heads.map(({ j, c }) => [j.id, c.headSha])));
    const [inputs, records] = await Promise.all([
      db
        .selectDistinct({ id: jobInput.jobId, user: jobInput.userId })
        .from(jobInput)
        .where(
          and(
            eq(jobInput.organizationId, org),
            sql`${jobInput.jobId} in (select jsonb_object_keys(${pairs}::jsonb))`,
          ),
        ),
      db
        .selectDistinctOn([evidence.jobId, evidence.kind, evidence.name])
        .from(evidence)
        .where(
          and(
            eq(evidence.organizationId, org),
            sql`(${evidence.jobId},${evidence.headSha}) in (select * from jsonb_each_text(${pairs}::jsonb))`,
          ),
        )
        .orderBy(evidence.jobId, evidence.kind, evidence.name, desc(evidence.sequence)),
    ]);
    for (const row of inputs) {
      if (!authors.has(row.id)) authors.set(row.id, new Set());
      if (row.user) authors.get(row.id)!.add(row.user);
    }
    for (const row of records) {
      if (row.retired) continue;
      if (!proof.has(row.jobId)) proof.set(row.jobId, []);
      proof.get(row.jobId)!.push(row);
    }
  }
  return {
    unpublished: await unpublished(
      db,
      org,
      heads.map(({ j }) => j.id),
    ),
    proof,
    authors,
    mergers,
    setups: await guardedSetups(
      db,
      org,
      heads.map(({ p }) => p),
    ),
    floor: heads.length ? (await organizationRules(db, org)).floor : null,
  };
}

export function mergeReadiness(
  { p, j, c }: Context,
  facts: Awaited<ReturnType<typeof mergeFacts>>,
  principal?: Principal,
) {
  if (facts.floor) p = { ...p, policy: applyFloor(p.policy, facts.floor) };
  // What people made is never Shift's to merge.
  if (c.pull && p.policy.mergeBy === "shift")
    p = { ...p, policy: { ...p.policy, mergeBy: "person" } };
  const voters = facts.mergers.get(p.id) ?? new Set<string>();
  const second = p.policy.mergeBy === "second";
  const steered = (id: string) =>
    j.requestedBy === id ||
    j.runBy === id ||
    facts.authors.get(j.id)?.has(id) ||
    c.pull?.authors.includes(id);
  const unknown =
    second && c.pull?.unknown
      ? "Shift cannot verify a second person. Link the pull request’s authors, committers and labeler to their accounts."
      : null;
  const independent = (id: string) => !second || (!unknown && !steered(id));
  const evidence = (facts.proof.get(j.id) ?? []).map((e) => {
    const vote =
      e.kind === "approval" || e.kind === "review" || (e.kind === "agent_review" && e.userId);
    let discounted: string | null = null;
    if (vote && e.conclusion === "success") {
      if (e.userId && !voters.has(e.userId))
        discounted = "The approver no longer has merge access.";
      else if (!e.userId && (second || e.kind === "approval"))
        discounted = "This approval has no linked account.";
      else if (e.userId && !independent(e.userId))
        discounted =
          unknown ??
          (c.pull?.authors.includes(e.userId)
            ? "The approver worked on this pull request."
            : "The approver started or steered this job.");
    }
    const required =
      e.kind === "check"
        ? p.policy.requiredChecks.length
          ? p.policy.requiredChecks.includes(e.name)
          : !e.tolerated
        : e.kind === "agent_review"
          ? p.policy.reviewAgentId === e.name
          : p.policy.mergeBy !== "shift";
    return { ...e, required, discounted };
  });
  const merging = changeMachine.allows(c.state, "mergeRefused");
  const result = gates({
    state: merging || c.state === "merged" ? "open" : c.state,
    headSha: c.headSha,
    files: c.files,
    policy: p.policy,
    setup: facts.setups.get(p.id),
    evidence: evidence.map((e) => (e.discounted ? { ...e, conclusion: "neutral" as const } : e)),
  });
  if (p.policy.mergeBy !== "shift") result.automaticBlockers.push("A person merges this change.");
  const reasons: string[] = unknown ? [unknown] : [];
  if (!c.observedAt || !c.number) reasons.push("Refresh the pull request first.");
  if (j.authority !== "shift") reasons.push("Review this change in Lictory.");
  if (p.pausedAt || p.archivedAt) reasons.push("Resume the project first.");
  if (jobMachine.allows(j.state, "cancel")) reasons.push("Wait for the job to finish.");
  if (
    c.mergeRequestedBy?.kind === "person" &&
    c.mergeIntent &&
    !independent(c.mergeRequestedBy.userId)
  )
    reasons.push(
      "The organization now requires a second person to merge. Ask someone who did not start or steer this job.",
    );
  if (c.mergeIssue) reasons.push(c.mergeIssue);
  const blocker = facts.unpublished.get(j.id);
  if (blocker) reasons.push(blocker);
  const theirs = [...result.theirs, unknown, DRAFT];
  result.blockers.unshift(...reasons);
  result.automaticBlockers.unshift(...reasons);
  if (evidence.some((e) => e.feedbackId && !c.repairs.includes(e.feedbackId))) {
    const feedback = "Review feedback still needs a response.";
    result.automaticBlockers.push(feedback);
    result.warnings.push(feedback);
  }
  if (jobMachine.allows(j.state, "retry"))
    result.automaticBlockers.push("The job's last run did not finish. Retry it or merge by hand.");
  if (c.publishedHeadSha !== c.headSha && result.review !== "approved")
    result.automaticBlockers.push("Someone else changed the branch. Approve the new commit first.");
  const decisions: ChangeDecision[] = [];
  if (
    principal?.kind === "person" &&
    !principal.token &&
    voters.has(principal.userId) &&
    changeMachine.allows(c.state, "requestMerge") &&
    c.observedAt &&
    j.authority === "shift"
  ) {
    const mine = evidence.some(
      (e) => e.kind === "approval" && e.userId === principal.userId && e.conclusion === "success",
    );
    if (mine) decisions.push("withdraw-approval");
    else if (independent(principal.userId)) decisions.push("approve");
    else if (result.review === "approved") result.warnings.push("A second person must merge.");
    if (!result.blockers.length && independent(principal.userId)) decisions.push("merge");
    if (p.policy.reviewAgentId && !p.pausedAt && !p.archivedAt) {
      decisions.push("rerun-review");
      if (independent(principal.userId)) decisions.push("override-review");
    }
  }
  return {
    ...result,
    waiting: result.waiting || c.mergeIssue === CHECKING,
    /** What the agent could not do for a pull request of people. Merging it is up to them. */
    left: c.problem ? [c.problem] : result.blockers.filter((b) => !theirs.includes(b)),
    decisions,
    mergeBy: p.policy.mergeBy,
    publishedHeadSha: c.publishedHeadSha,
    reviewJobId: c.reviewJobId,
    evidence: evidence.map(
      ({ kind, name, conclusion, userId, url, detail, at, required, discounted }) => ({
        kind,
        name,
        conclusion,
        userId,
        url,
        detail,
        at: at.toISOString(),
        required,
        discounted,
      }),
    ),
  };
}

/** A script waits for the project's evidence, independent of who is reading it. */
export function reviewState(
  { p, j, c }: Context,
  gate: ReturnType<typeof mergeReadiness>,
  wait: JobView["wait"],
  openRequests: number,
): JobView["change"]["readiness"] {
  const person = (reason: string) => ({ state: "needs_person" as const, reason });
  const waiting = (reason: string) => ({ state: "waiting" as const, reason });
  if (!p.connectionId || j.authority !== "shift" || j.sourceKind === "review")
    return {
      state: "unsupported",
      reason: !p.connectionId
        ? "No code host is connected."
        : "This job has no Shift pull request.",
    };
  if (openRequests) return person("Answer the open request.");
  if (wait && ["person", "held", "paused", "setup"].includes(wait.on)) return person(wait.text);
  if (jobMachine.allows(j.state, "retry")) return person(j.error ?? j.reason ?? "Retry the job.");
  if (jobMachine.allows(j.state, "cancel"))
    return j.followUps
      ? { state: "repairing", reason: wait?.text ?? "Repair in progress." }
      : waiting(wait?.text ?? "Job in progress.");
  if (c.problem && !c.queuedHeadSha) return person(c.problem);
  if (c.state === "none" || c.state === "closed")
    return person("There is no open change to review.");
  if (c.state === "pushed" || !c.observedAt) return waiting("Waiting for the code host.");
  if (c.state === "merged" && gate.blockers.length)
    return person("Already merged without all required evidence for this commit.");
  if (gate.waiting && !p.pausedAt && !p.archivedAt) return waiting("Waiting for checks or review.");
  const blockers = gate.mergeBy === "shift" ? gate.automaticBlockers : gate.blockers;
  return blockers.length ? person(blockers.join(" ")) : { state: "ready", reason: null };
}
