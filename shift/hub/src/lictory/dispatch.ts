import { jobMachine, projectInput } from "@lictory/shift-contracts";
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { connection, job, lictorySession as session, project } from "../db/schema.ts";
import type { ProjectRow } from "../domain/access.ts";
import { newId, own, ShiftError, type Actor, type Hub, type Write } from "../domain/core.ts";
import { addMessage, createJob, lockJob, moveJob, type JobRow } from "../domain/jobs.ts";
import { mayPublish } from "../domain/work.ts";
import { validateRepository } from "../hosts/credentials.ts";
import { address, allows, configOf, type Link } from "./connections.ts";
import { fleet } from "./fleet.ts";
import { nowhere } from "./git.ts";
import type { Assignment, Repository, WorkWait } from "./protocol.ts";
import { lictoryActor, same, storeGit, type Session } from "./sessions.ts";

const later = (text: string): WorkWait => ({ text: text.slice(0, 400), until: null });

/** `payments-api` becomes PA, `ledger` LEDG, and a number is added to what is taken. */
async function freeKey(w: Write, name: string) {
  const words = name.toUpperCase().match(/[A-Z][A-Z0-9]*/g) ?? ["LICTORY"];
  const letters = words.length > 1 ? words.map((s) => s[0]).join("") : words[0]!;
  const base = letters.slice(0, 4).padEnd(2, "X");
  const rows = await w.tx
    .select({ key: project.key })
    .from(project)
    .where(eq(project.organizationId, w.organizationId));
  const taken = new Set(rows.map((r) => r.key));
  for (let n = 1; ; n++) {
    const key = n === 1 ? base : `${base}${n}`;
    if (!taken.has(key)) return key;
  }
}

/** A connection of Shift's own that reaches a repository Lictory gives no credential for. */
async function hostFor(w: Write, fullName: string, cloneUrl: string) {
  const rows = await w.tx
    .select()
    .from(connection)
    .where(
      and(
        eq(connection.organizationId, w.organizationId),
        inArray(connection.kind, ["github", "gitlab"]),
        isNotNull(connection.secretId),
      ),
    );
  return rows.find((row) => {
    try {
      validateRepository(row, fullName, cloneUrl);
      return true;
    } catch {
      return false;
    }
  });
}

/** The project of a repository. The first session there makes it, where the connection allows it. */
async function projectFor(
  hub: Hub,
  w: Write,
  link: Link,
  repo: Repository | null,
): Promise<ProjectRow | WorkWait> {
  const key = repo && address(repo.url);
  if (repo && !key) return later("Shift cannot use this repository's address.");
  const mine = await w.tx
    .select()
    .from(project)
    .where(
      and(
        eq(project.organizationId, w.organizationId),
        eq(project.lictoryConnectionId, link.id),
        isNull(project.archivedAt),
      ),
    );
  const found = mine.find((p) =>
    repo ? address(p.cloneUrl) === key : p.cloneUrl === nowhere(hub),
  );
  if (found) return found;
  if (key && !allows(configOf(link), key))
    return later(`Shift does not take work in ${key}. Allow it in its Lictory settings.`);
  const fullName = key ? key.slice(key.indexOf("/") + 1) : "none";
  const cloneUrl = repo?.url ?? nowhere(hub);
  const name = key ? fullName.split("/").at(-1)!.slice(0, 80) : "No repository";
  const input = projectInput.parse({
    name,
    key: await freeKey(w, name),
    repository: {
      connectionId: (key && !repo.auth && (await hostFor(w, fullName, cloneUrl))?.id) || null,
      fullName,
      cloneUrl,
      defaultBranch: repo?.baseBranch ?? "main",
    },
  });
  const { repository, ...rest } = input;
  const [row] = await w.tx
    .insert(project)
    .values({
      id: newId("prj"),
      organizationId: w.organizationId,
      ...rest,
      connectionId: repository.connectionId,
      repository: repository.fullName,
      cloneUrl: repository.cloneUrl,
      defaultBranch: repository.defaultBranch,
      lictoryConnectionId: link.id,
    })
    .returning();
  await w.audit(
    lictoryActor(link.id),
    "project.create",
    { kind: "project", id: row!.id, name },
    { repository: fullName },
  );
  await w.notify("project", row!.id, row!.id);
  await w.notify("settings", link.id);
  return row!;
}

/** What the agent is told: how Lictory's sessions work, then the task. */
const taskOf = (a: Assignment) =>
  [a.guidance, a.prompt, a.workItem && `Work item: ${a.workItem.key} ${a.workItem.title}`]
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
  const by = lictoryActor(link.id);
  const at = await projectFor(hub, w, link, repo);
  if (!("id" in at)) return at;
  const [target] = await w.tx
    .select()
    .from(project)
    .where(own(project, org, at.id))
    .for("update");
  if (!target || target.lictoryConnectionId !== link.id)
    return later("The project has just changed.");
  const { profile, wait } = (await fleet(hub, w.tx, org)).choose(
    target,
    a.agent.harness,
    a.agent.model,
  );
  if (!profile || wait) return wait;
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
  if (repo && !target.connectionId) await storeGit(hub, w, s, repo);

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
