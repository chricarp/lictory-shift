import { isDeepStrictEqual } from "node:util";
import {
  projectInput,
  projectRole,
  type ProjectCapability,
  type ProjectRole,
} from "@lictory/shift-contracts";
import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { z } from "zod";
import { member, user } from "../db/auth-schema.ts";
import { validateRepository } from "../hosts/credentials.ts";
import { seen } from "../hosts/remote.ts";
import { connection, job, agent, project, projectMember } from "../db/schema.ts";
import {
  actor,
  projectCapabilitiesOf,
  readableProjects,
  refresh,
  requireCan,
  requireProject,
  type Principal,
  type ProjectRow,
} from "./access.ts";
import { closeBreaker, hostKey, retryHost } from "./breaker.ts";
import { newId, notFound, ShiftError, write, type Hub, type Write, own } from "./core.ts";
import { jobName } from "./jobs.ts";
import { branchRuns } from "./repairs.ts";
import { organizationRules, policyOf, requireShared, sharedConnections } from "./settings.ts";

function checkRepository(hub: Hub, url: string): void {
  // Git runs other transports as commands, so only these ever reach a node.
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ShiftError("invalid", "Use the repository's https address.");
  }
  if (parsed.username || parsed.password)
    throw new ShiftError(
      "invalid",
      "Leave credentials out of the address. Add a code host connection instead.",
    );
  const local = parsed.protocol === "file:" && hub.config.SHIFT_LOCAL_REPOSITORIES;
  if (!["https:", "http:"].includes(parsed.protocol) && !local)
    throw new ShiftError("invalid", "Use the repository's https address.");
}
async function checkReferences(
  w: Write,
  input: z.output<typeof projectInput>,
  before?: ProjectRow,
): Promise<void> {
  const { modelConnections } = input.policy;
  await requireShared(w.tx, w.organizationId, modelConnections, before?.policy.modelConnections);
  const agents = [
    input.defaultAgentId,
    input.policy.reviewAgentId,
    ...Object.values(input.policy.intake.agents ?? {}),
  ].filter((id) => id !== null);
  for (const id of agents) {
    const [row] = await w.tx
      .select({ id: agent.id })
      .from(agent)
      .where(
        and(eq(agent.id, id), eq(agent.organizationId, w.organizationId), isNull(agent.archivedAt)),
      );
    if (!row) throw notFound("agent");
  }
  if (input.repository.connectionId) {
    const [row] = await w.tx
      .select()
      .from(connection)
      .where(
        and(
          eq(connection.id, input.repository.connectionId),
          eq(connection.organizationId, w.organizationId),
        ),
      );
    if (!row || row.kind === "lictory") throw notFound("connection");
    validateRepository(row, input.repository.fullName, input.repository.cloneUrl);
  }
}
const columns = (
  { repository, ...rest }: z.output<typeof projectInput>,
  before: Pick<ProjectRow, "visibility" | "defaultBranch">,
) => ({
  ...rest,
  visibility: rest.visibility ?? before.visibility,
  connectionId: repository.connectionId,
  repository: repository.fullName,
  cloneUrl: repository.cloneUrl,
  defaultBranch: repository.defaultBranch ?? before.defaultBranch,
});
const unique = (error: unknown): never => {
  const cause = (error as { cause?: { code?: string } }).cause;
  if (cause?.code === "23505") throw new ShiftError("conflict", "Another project uses this key.");
  throw error;
};

/** What a person or a script adds: a project whose repository answered. */
export async function addProject(
  hub: Hub,
  principal: Principal,
  raw: z.input<typeof projectInput>,
): Promise<ProjectRow> {
  const input = projectInput.parse(raw);
  checkRepository(hub, input.repository.cloneUrl);
  requireCan(principal, "createProject");
  if (input.repository.connectionId) requireCan(principal, "manageConnections");
  return createProject(hub, principal, {
    ...input,
    repository: await seen(hub, principal, input.repository),
  });
}
export function createProject(
  hub: Hub,
  principal: Principal,
  raw: z.input<typeof projectInput>,
): Promise<ProjectRow> {
  const input = projectInput.parse(raw);
  checkRepository(hub, input.repository.cloneUrl);
  return write(hub, principal.organizationId, async (w) => {
    const now = await refresh(w.tx, principal);
    requireCan(now, "createProject");
    if (input.repository.connectionId) requireCan(now, "manageConnections");
    await checkReferences(w, input);
    const by = actor(now);
    const rules = await organizationRules(w.tx, w.organizationId);
    const id = newId("prj");
    const [row] = await w.tx
      .insert(project)
      .values({
        id,
        organizationId: w.organizationId,
        ...columns(input, {
          visibility: rules.privateProjects ? "private" : "organization",
          defaultBranch: "main",
        }),
        policyChangedBy: by.id,
      })
      .returning();
    // Whoever creates a project looks after it, also when their role alone would not let them.
    await w.tx.insert(projectMember).values({ projectId: id, userId: by.id, role: "maintainer" });
    await w.audit(
      by,
      "project.create",
      { kind: "project", id, name: input.name },
      { repository: input.repository.fullName, policy: input.policy },
    );
    await w.notify("project", id, id);
    return row!;
  }).catch(unique);
}

/** Runs a maintainer's change with the project locked. */
export const manageProject = <T>(
  hub: Hub,
  principal: Principal,
  id: string,
  run: (w: Write, row: ProjectRow, by: ReturnType<typeof actor>) => Promise<T>,
  capability: ProjectCapability = "manageProject",
): Promise<T> =>
  write(hub, principal.organizationId, async (w) => {
    const now = await refresh(w.tx, principal);
    await w.tx
      .select({ id: project.id })
      .from(project)
      .where(and(eq(project.id, id), eq(project.organizationId, w.organizationId)))
      .for("no key update");
    const row = await requireProject(w.tx, now, id, capability);
    const result = await run(w, row, actor(now));
    await w.notify("project", id, id);
    return result;
  });

export async function updateProject(
  hub: Hub,
  principal: Principal,
  id: string,
  raw: z.input<typeof projectInput>,
): Promise<void> {
  const input = projectInput.parse(raw);
  checkRepository(hub, input.repository.cloneUrl);
  const before = await requireProject(hub.db, principal, id, "manageProject");
  const { connectionId, cloneUrl, defaultBranch } = input.repository;
  const moved = before.cloneUrl !== cloneUrl || before.connectionId !== connectionId;
  const renamed = defaultBranch !== undefined && defaultBranch !== before.defaultBranch;
  if (moved || renamed) {
    if (connectionId) requireCan(principal, "manageConnections");
    // Another repository has a default of its own, unless somebody named one just now.
    const asked = { ...input.repository, defaultBranch: renamed ? defaultBranch : undefined };
    input.repository = await seen(hub, principal, asked);
  }
  return manageProject(hub, principal, id, async (w, row, by) => {
    if (
      row.connectionId !== input.repository.connectionId ||
      row.repository !== input.repository.fullName ||
      row.cloneUrl !== input.repository.cloneUrl
    ) {
      if (row.connectionId || input.repository.connectionId) {
        requireCan(await refresh(w.tx, principal), "manageConnections");
        const [used] = await w.tx
          .select({ id: job.id })
          .from(job)
          .where(
            and(
              eq(job.organizationId, w.organizationId),
              eq(job.projectId, id),
              isNotNull(job.baseSha),
            ),
          )
          .limit(1);
        if (
          used &&
          (row.repository !== input.repository.fullName ||
            row.cloneUrl !== input.repository.cloneUrl)
        )
          throw new ShiftError(
            "conflict",
            "This repository has jobs. Create another project to change repositories.",
          );
        if (used && row.connectionId && !row.archivedAt)
          throw new ShiftError(
            "conflict",
            "Archive this project before disconnecting its code host.",
          );
      }
    }
    await checkReferences(w, input, row);
    if (row.lictoryConnectionId && row.cloneUrl !== input.repository.cloneUrl)
      throw new ShiftError(
        "conflict",
        "Take this project back from Lictory in Settings before changing its repository.",
      );
    const policyChanged = !isDeepStrictEqual(row.policy, input.policy);
    await w.tx
      .update(project)
      .set({
        ...columns(input, row),
        ...(policyChanged && { policyVersion: row.policyVersion + 1, policyChangedBy: by.id }),
      })
      .where(own(project, w.organizationId, id));
    await w.audit(
      by,
      "project.update",
      { kind: "project", id, name: input.name },
      policyChanged
        ? { policy: { from: row.policy, to: input.policy, version: row.policyVersion + 1 } }
        : {},
    );
    // Jobs that never got to the repository begin at what is right now.
    await w.tx
      .update(job)
      .set({ baseBranch: input.repository.defaultBranch ?? row.defaultBranch })
      .where(
        and(
          eq(job.organizationId, w.organizationId),
          eq(job.projectId, id),
          eq(job.baseBranch, row.defaultBranch),
          isNull(job.baseSha),
        ),
      );
    if (moved || renamed) await closeBreaker(w, "host", hostKey(row));
    await w.notify("work", id);
  }).catch(unique);
}
export const retryRepository = (hub: Hub, principal: Principal, id: string) =>
  manageProject(hub, principal, id, async (w, row) => {
    if (row.connectionId) throw new ShiftError("conflict", "Check the connection in Code hosts.");
    await retryHost(w, id);
  });

export const setProjectPaused = (hub: Hub, principal: Principal, id: string, paused: boolean) =>
  manageProject(hub, principal, id, async (w, row, by) => {
    if ((row.pausedAt !== null) === paused) return;
    await w.tx
      .update(project)
      .set({ pausedAt: paused ? new Date() : null, stopped: false })
      .where(own(project, w.organizationId, id));
    await w.audit(by, paused ? "project.pause" : "project.resume", {
      kind: "project",
      id,
      name: row.name,
    });
    await w.notify("work", id);
  });
export const setProjectArchived = (hub: Hub, principal: Principal, id: string, archived: boolean) =>
  manageProject(hub, principal, id, async (w, row, by) => {
    if ((row.archivedAt !== null) === archived) return;
    await w.tx
      .update(project)
      .set({ archivedAt: archived ? new Date() : null })
      .where(own(project, w.organizationId, id));
    await w.audit(by, archived ? "project.archive" : "project.restore", {
      kind: "project",
      id,
      name: row.name,
    });
  });

export const setProjectMember = (
  hub: Hub,
  principal: Principal,
  id: string,
  userId: string,
  role: ProjectRole | null,
) =>
  manageProject(hub, principal, id, async (w, row, by) => {
    const [person] = await w.tx
      .select({ name: user.name })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(and(eq(member.organizationId, w.organizationId), eq(member.userId, userId)))
      .for("share", { of: member });
    if (!person) throw notFound("person");
    if (role === null)
      await w.tx
        .delete(projectMember)
        .where(and(eq(projectMember.projectId, id), eq(projectMember.userId, userId)));
    else
      await w.tx
        .insert(projectMember)
        .values({ projectId: id, userId, role: projectRole.parse(role) })
        .onConflictDoUpdate({
          target: [projectMember.projectId, projectMember.userId],
          set: { role, managed: false },
        });
    await w.audit(
      by,
      role ? "project.member.set" : "project.member.remove",
      { kind: "person", id: userId, name: person.name },
      { projectId: id, project: row.name, role },
    );
  });

export async function listProjects(hub: Hub, principal: Principal, archived = false) {
  const rows = await hub.db
    .select({ project, memberRole: projectMember.role })
    .from(project)
    .leftJoin(
      projectMember,
      and(
        eq(projectMember.projectId, project.id),
        eq(projectMember.userId, principal.kind === "person" ? principal.userId : ""),
      ),
    )
    .where(
      and(
        readableProjects(principal),
        archived ? isNotNull(project.archivedAt) : isNull(project.archivedAt),
      ),
    )
    .orderBy(asc(sql`lower(${project.name})`));
  return rows.map(({ project: p, memberRole }) =>
    projectView(
      p,
      projectCapabilitiesOf(principal, p.id, { visibility: p.visibility, memberRole }),
    ),
  );
}
export function projectView(p: ProjectRow, capabilities: ProjectCapability[]) {
  return {
    id: p.id,
    name: p.name,
    key: p.key,
    visibility: p.visibility,
    repository: {
      connectionId: p.connectionId,
      fullName: p.repository,
      cloneUrl: p.cloneUrl,
      defaultBranch: p.defaultBranch,
    },
    defaultAgentId: p.defaultAgentId,
    instructions: p.instructions,
    setupCommand: p.setupCommand,
    policy: p.policy,
    hostProblem: p.connectionId
      ? null
      : "Connect a code host to enable issue starts, repairs and agent reviews.",
    policyVersion: p.policyVersion,
    managedBy: p.lictoryConnectionId ? ("lictory" as const) : ("shift" as const),
    paused: p.pausedAt !== null,
    archived: p.archivedAt !== null,
    capabilities,
  };
}
/** Whom a maintainer can add: every person of the organization, by name only. */
export async function listCandidates(hub: Hub, principal: Principal, id: string) {
  await requireProject(hub.db, principal, id, "manageProject");
  return hub.db
    .select({ id: user.id, name: user.name })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(eq(member.organizationId, principal.organizationId))
    .orderBy(asc(user.name));
}
async function runsOf(hub: Hub, p: ProjectRow) {
  const runs = branchRuns(p);
  const ids = runs.flatMap((r) => r.jobId ?? []);
  const jobs = ids.length
    ? await hub.db
        .select({ id: job.id, number: job.number })
        .from(job)
        .where(and(eq(job.organizationId, p.organizationId), inArray(job.id, ids)))
    : [];
  return runs.map(({ name, state, url, at, failed, reason, canceled, flakes, jobId }) => {
    const made = jobs.find((j) => j.id === jobId);
    return {
      name,
      state,
      url,
      at,
      failed,
      reason,
      canceled,
      flakes,
      job: made ? { id: made.id, name: jobName(p.key, made.number) } : null,
    };
  });
}
export async function readProject(hub: Hub, principal: Principal, id: string) {
  const { capabilities, ...row } = await requireProject(hub.db, principal, id, "readProject");
  const members = await hub.db
    .select({ id: user.id, name: user.name, role: projectMember.role })
    .from(projectMember)
    .innerJoin(user, eq(user.id, projectMember.userId))
    .where(eq(projectMember.projectId, id))
    .orderBy(asc(user.name));
  const effectivePolicy = await policyOf(hub.db, row);
  return {
    ...projectView(row, capabilities),
    effectivePolicy: row.connectionId
      ? effectivePolicy
      : {
          ...effectivePolicy,
          intake: { ...effectivePolicy.intake, enabled: false },
          repairLabel: null,
          repairDefaultBranch: false,
          maxFollowUps: 0,
          reviewAgentId: null,
        },
    /** How the default branch stands, per workflow. */
    runs: await runsOf(hub, row),
    /** What a maintainer can choose from. */
    modelConnections: capabilities.includes("manageProject")
      ? await sharedConnections(hub.db, principal.organizationId)
      : [],
    members,
  };
}
