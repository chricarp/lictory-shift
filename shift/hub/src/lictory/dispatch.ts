import { jobMachine } from "@lictory/shift-contracts";
import { and, eq, inArray } from "drizzle-orm";
import { job, lictorySession as session, project } from "../db/schema.ts";
import { own, ShiftError, type Actor, type Hub, type Write } from "../domain/core.ts";
import { addMessage, createJob, lockJob, moveJob, type JobRow } from "../domain/jobs.ts";
import { mayPublish } from "../domain/work.ts";
import { configOf, listOf, type Link } from "./connections.ts";
import { fleet, later } from "./fleet.ts";
import { hostFor, makeProject } from "./projects.ts";
import type { Assignment, Repository, WorkWait } from "./protocol.ts";
import { address, names } from "./repositories.ts";
import { lictoryActor, same, storeGit, type Session } from "./sessions.ts";

const taskOf = (a: Assignment) =>
  [a.prompt, a.workItem && `Work item: ${a.workItem.key} ${a.workItem.title}`]
    .filter(Boolean)
    .join("\n\n");

/** Puts a claimed session to work. Returns why it cannot start now, and has then changed nothing. */
export async function dispatch(
  hub: Hub,
  w: Write,
  link: Link,
  s: Session,
  a: Assignment,
  repo: Repository | null,
): Promise<WorkWait | null> {
  const org = w.organizationId;
  const by = lictoryActor(link.id, a.requestedBy?.name);
  const list = listOf(link);
  const key = repo && address(repo.url);
  if (repo && !key) return later("Shift cannot use this repository's address.");
  const runs = await fleet(hub, w.tx, org);
  const found = runs.place(list, key);
  if (!("project" in found)) return found;
  const { profile, wait } = runs.choose(found.project, a.agent.fleetAgentId ?? "");
  if (!profile || wait) return wait;
  // Shift's own access is for repositories an administrator named, not for all a rule lets in.
  const access =
    repo && !repo.auth ? (found.project?.connectionId ?? (await hostFor(w, repo))) : null;
  if (access && !names(list, key!))
    return later(
      `Lictory gave no access to ${key}. Name it in Shift's settings to use Shift's own.`,
    );
  const at = found.project ?? (await makeProject(hub, w, list, repo, by));
  const [target] = await w.tx
    .select()
    .from(project)
    .where(own(project, org, at.id))
    .for("update");
  if (!target || target.lictoryConnectionId !== link.id)
    return later("The project has just changed.");
  if (access && !target.connectionId)
    await w.tx
      .update(project)
      .set({ connectionId: access })
      .where(own(project, org, target.id));
  const branch = repo?.branch ?? `lictory/${a.sessionId}`;
  const others = await w.tx
    .select({ number: job.number, sourceKey: job.sourceKey })
    .from(job)
    .where(
      and(
        eq(job.organizationId, org),
        eq(job.projectId, target.id),
        eq(job.branch, branch),
        inArray(job.state, [...jobMachine.steps.cancel.from]),
      ),
    );
  const other = others.find((o) => o.sourceKey !== a.sessionId);
  if (other) return later(`${target.key}-${other.number} still works on the branch ${branch}.`);
  if (repo) await storeGit(hub, w, s, repo);

  const url = a.sessionUrl ? URL.parse(a.sessionUrl) : null;
  const task = taskOf(a);
  const { job: row, created } = await createJob(
    w,
    target,
    {
      title: a.title.slice(0, 200),
      task,
      authority: "lictory",
      branch,
      baseBranch: repo?.baseBranch ?? null,
      // Without a repository there is nowhere to push to.
      readOnly: a.readOnly || !repo,
      source: {
        kind: "lictory",
        key: a.sessionId,
        url: url && url.origin === configOf(link).url && !url.username ? url.href : null,
        label: a.workItem?.key ?? a.agent.name,
      },
      interactive: false,
      priority: "normal",
      profileId: profile.id,
      requestedBy: null,
      requester: a.requestedBy ?? null,
    },
    by,
  );
  if (!created) await runAgain(w, await lockJob(w.tx, org, row.id), { branch, task, profile, by });
  await w.tx
    .update(session)
    .set({
      jobId: row.id,
      eventBase: created ? 0 : row.lastEventSeq,
      ...(!created && {
        usedBefore: {
          inputTokens: row.inputTokens,
          outputTokens: row.outputTokens,
          costMicroUsd: row.costMicroUsd,
        },
      }),
    })
    .where(same(s));
  return null;
}

/** The session was here before: its job goes on from what it saved. */
async function runAgain(
  w: Write,
  row: JobRow,
  {
    branch,
    task,
    profile,
    by,
  }: { branch: string; task: string; profile: { id: string }; by: Actor },
) {
  if (row.branch !== branch)
    throw new ShiftError("conflict", `This session worked on ${row.branch} before, not ${branch}.`);
  // Its agent may go on with its own conversation, which holds the task as it was.
  if (row.generation && row.task !== task) await addMessage(w, row, task, by);
  const done = jobMachine.allows(row.state, "followUp");
  const publish = done && (await mayPublish(w.tx, w.organizationId, row.id));
  await moveJob(
    w,
    row,
    done ? "followUp" : "retry",
    "queued",
    {
      nextReason: !row.generation
        ? "start"
        : publish
          ? "publish"
          : row.error
            ? "retry"
            : "recovery",
      handoff: row.error,
      task,
      profileId: profile.id,
      recoveries: 0,
      notBefore: null,
      error: null,
    },
    by,
  );
  await w.audit(by, "job.retry", { kind: "job", id: row.id });
}
