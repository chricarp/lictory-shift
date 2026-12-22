import { jobMachine } from "@lictory/shift-contracts";
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { job, lictorySession as session, project } from "../db/schema.ts";
import { ShiftError, type Hub, type Write } from "../domain/core.ts";
import { createJob, lockJob, moveJob } from "../domain/jobs.ts";
import { address, bind, configOf, runnerActor, type Link } from "./connections.ts";
import { fleet } from "./fleet.ts";
import type { Assignment, Repository } from "./protocol.ts";
import { same, storeGit, type Session } from "./sessions.ts";

export async function dispatch(
  hub: Hub,
  w: Write,
  link: Link,
  s: Session,
  a: Assignment,
  repo: Repository | null,
) {
  const key = repo && address(repo.url);
  const c = configOf(link);
  if (
    !key ||
    !repo ||
    (a.repository?.url && address(a.repository.url) !== key) ||
    (a.repository?.branch && a.repository.branch !== repo.branch)
  )
    throw new ShiftError("invalid", "Link a repository and branch in Lictory and retry.");
  const by = runnerActor(link.id);
  const org = w.organizationId;
  const rows = await w.tx
    .select()
    .from(project)
    .where(and(eq(project.organizationId, org), isNull(project.archivedAt)));
  const matches = rows.filter((t) => address(t.cloneUrl) === key);
  const chosen =
    matches.find((t) => t.lictoryConnectionId === link.id) ??
    (matches.length === 1 ? matches[0] : null);
  const unmapped = () =>
    new ShiftError(
      "invalid",
      "Map this repository to one Shift project in Lictory settings and retry.",
    );
  if (!chosen) throw unmapped();
  const [target] = await w.tx
    .select()
    .from(project)
    .where(
      and(eq(project.organizationId, org), eq(project.id, chosen.id), isNull(project.archivedAt)),
    )
    .for("update");
  if (!target || target.cloneUrl !== chosen.cloneUrl || target.pausedAt) throw unmapped();
  if (target.lictoryConnectionId !== link.id) {
    if (
      target.lictoryConnectionId ||
      target.visibility !== "organization" ||
      c.permitted[target.id] !== target.cloneUrl
    )
      throw unmapped();
    await bind(w, target, link.id, true, by);
  }
  const picked = (await fleet(hub, w.tx, org, c.acceptedHarnesses)).choose(
    target.id,
    target.defaultProfileId,
    a.agent.harness,
    a.agent.model,
  );
  if (!picked)
    throw new ShiftError(
      "invalid",
      `Choose a default shared profile and available pool for ${a.agent.harness.slice(0, 80)}${a.agent.model ? " / " + a.agent.model.slice(0, 200) : ""} in Shift, then retry.`,
    );
  const [other] = await w.tx
    .select({ id: job.id })
    .from(job)
    .where(
      and(
        eq(job.organizationId, org),
        eq(job.projectId, target.id),
        eq(job.branch, repo.branch),
        inArray(job.state, [...jobMachine.steps.cancel.from]),
      ),
    )
    .limit(1);
  if (other)
    throw new ShiftError(
      "conflict",
      "Another job owns this branch. Stop it or use a different branch.",
    );
  const [conflict] = await w.tx
    .select({ id: job.id })
    .from(job)
    .where(
      and(
        eq(job.organizationId, org),
        eq(job.sourceKind, "lictory"),
        eq(job.sourceKey, s.sessionId),
        ne(job.projectId, target.id),
      ),
    );
  if (conflict) throw new ShiftError("conflict", "This session belongs to another project.");
  const url = a.sessionUrl && URL.parse(a.sessionUrl);
  const task = [a.agent.instructions, a.prompt].filter(Boolean).join("\n\n");
  const input = {
    title: a.title.slice(0, 200),
    task,
    authority: "lictory" as const,
    branch: repo.branch,
    baseBranch: repo.baseBranch,
    source: {
      kind: "lictory" as const,
      key: a.sessionId,
      url: url && url.origin === c.url && !url.username && !url.password ? url.href : null,
      label: a.workItem?.key ?? a.agent.name,
    },
    interactive: false,
    priority: "normal" as const,
    profileId: picked.id,
    requestedBy: null,
  };
  if (!target.connectionId && repo.auth) {
    if (!target.cloneUrl.startsWith("https://") || !repo.url.startsWith("https://"))
      throw new ShiftError("invalid", "Use HTTPS for Lictory git credentials.");
    await storeGit(hub, w, s, repo);
  }
  const result = await createJob(w, target, input, by);
  let base = 0;
  if (!result.created) {
    const [bound] = await w.tx
      .select({ id: session.connectionId })
      .from(session)
      .where(and(eq(session.organizationId, org), eq(session.jobId, result.job.id)));
    if (bound || a.attempt <= 1)
      throw new ShiftError("conflict", "This session is already bound. Retry it in Lictory.");
    const row = await lockJob(w.tx, org, result.job.id);
    if (
      row.authority !== "lictory" ||
      row.branch !== repo.branch ||
      row.baseBranch !== (repo.baseBranch ?? target.defaultBranch) ||
      !jobMachine.allows(row.state, "retry")
    )
      throw new ShiftError(
        "conflict",
        "This session was already run. Start a new session in Lictory.",
      );
    base = row.lastEventSeq;
    await moveJob(
      w,
      row,
      "retry",
      "queued",
      {
        nextReason: "retry",
        task,
        profileId: picked.id,
        recoveries: 0,
        notBefore: null,
        error: null,
        summary: null,
      },
      by,
    );
    await w.audit(by, "job.retry", { kind: "job", id: row.id }, { attempt: s.attempt });
  }
  const updated = await w.tx
    .update(session)
    .set({ jobId: result.job.id, eventBase: base })
    .where(and(same(s), sql`${session.expiresAt} > clock_timestamp()`))
    .returning({ id: session.jobId });
  if (!updated.length) throw new ShiftError("conflict", "The session expired. Retry in Lictory.");
}
