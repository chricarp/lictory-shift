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
import type { ChangeDecision } from "@lictory/shift-contracts/api";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { member } from "../db/auth-schema.ts";
import type { Executor } from "../db/client.ts";
import { evidence, jobInput, project, projectMember } from "../db/schema.ts";
import { projectCapabilitiesOf, type Principal } from "./access.ts";
import type { Context } from "./changes.ts";
import { gates } from "./gates.ts";
import { unpublished } from "./work.ts";

type Fact = typeof evidence.$inferSelect;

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
    floor: heads.length ? (await organizationRules(db, org)).floor : null,
  };
}

export function mergeReadiness(
  { p, j, c }: Context,
  facts: Awaited<ReturnType<typeof mergeFacts>>,
  principal?: Principal,
) {
  if (facts.floor) p = { ...p, policy: applyFloor(p.policy, facts.floor) };
  const voters = facts.mergers.get(p.id) ?? new Set<string>();
  const fourEyes = p.policy.fourEyes ?? voters.size >= 2;
  const steered = (id: string) =>
    j.requestedBy === id || j.runBy === id || facts.authors.get(j.id)?.has(id);
  const independent = (id: string) => !fourEyes || !steered(id);
  const evidence = (facts.proof.get(j.id) ?? []).map((e) => {
    const vote =
      e.kind === "approval" || e.kind === "review" || (e.kind === "agent_review" && e.userId);
    let discounted: string | null = null;
    if (vote && e.conclusion === "success") {
      if (e.userId && !voters.has(e.userId))
        discounted = "The approver no longer has merge access.";
      else if (!e.userId && (fourEyes || e.kind === "approval"))
        discounted = "An independent approval needs a linked account. Approve in Shift.";
      else if (e.userId && !independent(e.userId))
        discounted = "The approver started or steered this job.";
    }
    const required =
      e.kind === "check"
        ? p.policy.requiredChecks.length
          ? p.policy.requiredChecks.includes(e.name)
          : !e.tolerated
        : e.kind === "agent_review"
          ? p.policy.reviewProfileId === e.name
          : p.policy.requireHumanReview;
    return { ...e, required, discounted };
  });
  const merging = changeMachine.allows(c.state, "mergeRefused");
  const result = gates({
    state: merging ? "open" : c.state,
    headSha: c.headSha,
    files: c.files,
    policy: p.policy,
    evidence: evidence.map((e) => (e.discounted ? { ...e, conclusion: "neutral" as const } : e)),
  });
  for (const e of evidence) if (e.discounted) result.warnings.push(e.discounted);
  const reasons: string[] = [];
  if (!c.observedAt || !c.number) reasons.push("Refresh the pull request first.");
  if (p.lictoryConnectionId || j.authority !== "shift")
    reasons.push("Review this change in Lictory.");
  if (p.pausedAt || p.archivedAt) reasons.push("Resume the project first.");
  if (jobMachine.allows(j.state, "cancel")) reasons.push("Wait for the job to finish.");
  if (c.mergeIssue) reasons.push(c.mergeIssue);
  const { blocker, heldFiles = [] } = facts.unpublished.get(j.id) ?? {};
  if (blocker) reasons.push(blocker);
  result.blockers.unshift(...reasons);
  result.autopilotBlockers.unshift(...reasons);
  if (evidence.some((e) => e.feedbackId && !c.repairs.includes(e.feedbackId)))
    result.autopilotBlockers.push("Review feedback still needs a response.");
  if (heldFiles.length)
    result.autopilotBlockers.push(
      `The code host did not take ${heldFiles.slice(0, 3).join(", ")}.`,
    );
  if (c.publishedHeadSha !== c.headSha && result.review !== "approved")
    result.autopilotBlockers.push("Someone else changed the branch. Approve the new commit first.");
  const decisions: ChangeDecision[] = [];
  if (
    principal?.kind === "person" &&
    !principal.token &&
    voters.has(principal.userId) &&
    changeMachine.allows(c.state, "requestMerge") &&
    c.observedAt &&
    !p.lictoryConnectionId &&
    j.authority === "shift"
  ) {
    const mine = evidence.some(
      (e) => e.kind === "approval" && e.userId === principal.userId && e.conclusion === "success",
    );
    if (mine) decisions.push("withdraw-approval");
    else if (independent(principal.userId)) decisions.push("approve");
    else if (result.review !== "approved")
      result.warnings.push("Ask someone who did not start or steer this job to approve.");
    if (!result.blockers.length) decisions.push("merge");
    if (p.policy.reviewProfileId && !p.pausedAt && !p.archivedAt) {
      decisions.push("rerun-review");
      if (independent(principal.userId)) decisions.push("override-review");
    }
  }
  return {
    ...result,
    decisions,
    fourEyes,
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
