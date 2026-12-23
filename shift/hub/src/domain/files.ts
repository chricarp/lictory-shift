import { createHash } from "node:crypto";
import {
  fileName,
  MAX_AGENT_FILES,
  MOST_AGENT_FILES,
  type JobFile,
} from "@lictory/shift-contracts/files";
import { and, count, desc, eq, isNotNull, sql } from "drizzle-orm";
import { job, jobFile, project } from "../db/schema.ts";
import { readableProjects, type Principal } from "./access.ts";
import type { Executor } from "../db/client.ts";
import { notFound, ShiftError, type Hub } from "./core.ts";
import { keepFile } from "./keep-file.ts";
import { log, steer } from "./jobs.ts";
import { ProtocolError, withLease, type NodeRow } from "./leases.ts";
import { purposes, unseal } from "./secrets.ts";

// What people send along with a message, and what agents hand over. It goes with the job's other details.

const PURPOSE = purposes.file;

export const addFile = (
  hub: Hub,
  principal: Principal,
  jobId: string,
  given: string,
  content: Buffer,
): Promise<JobFile> =>
  steer(hub, principal, jobId, (w, row) => keepFile(hub, w, row.id, given, content));

export async function readFile(hub: Hub, principal: Principal, jobId: string, id: string) {
  const [found] = await hub.db
    .select({ name: jobFile.name, content: jobFile.content })
    .from(jobFile)
    .innerJoin(job, eq(job.id, jobFile.jobId))
    .innerJoin(project, eq(project.id, job.projectId))
    .where(
      and(
        eq(jobFile.organizationId, principal.organizationId),
        eq(jobFile.jobId, jobId),
        eq(jobFile.id, id),
        readableProjects(principal),
      ),
    );
  if (!found) throw notFound("file");
  return {
    name: found.name,
    content: unseal(hub.config, principal.organizationId, id, PURPOSE, found.content),
  };
}

/** What the agent handed over, each name as it is now. The caller has checked who asks. */
export const handedOver = async (db: Executor, organizationId: string, jobId: string) =>
  await db
    .selectDistinctOn([jobFile.name], { id: jobFile.id, name: jobFile.name, size: jobFile.size })
    .from(jobFile)
    .where(
      and(
        eq(jobFile.organizationId, organizationId),
        eq(jobFile.jobId, jobId),
        isNotNull(jobFile.digest),
      ),
    )
    .orderBy(jobFile.name, desc(jobFile.createdAt));

/** For the machine that runs the job. */
export const fileFor = (
  hub: Hub,
  by: NodeRow,
  lease: { attemptId: string; leaseToken: string },
  id: string,
): Promise<Buffer> =>
  withLease(hub, by, lease, async (w, row) => {
    const [found] = await w.tx
      .select({ content: jobFile.content })
      .from(jobFile)
      .where(
        and(
          eq(jobFile.organizationId, w.organizationId),
          eq(jobFile.jobId, row.id),
          eq(jobFile.id, id),
        ),
      );
    if (!found) throw new ProtocolError("invalid", "This job has no such file.");
    return unseal(hub.config, w.organizationId, id, PURPOSE, found.content);
  });

/** What the agent of a running job hands to people. */
export const fileFrom = (
  hub: Hub,
  by: NodeRow,
  lease: { attemptId: string; leaseToken: string },
  given: string,
  content: Buffer,
): Promise<JobFile> =>
  withLease(hub, by, lease, async (w, row) => {
    const mine = and(
      eq(jobFile.organizationId, w.organizationId),
      eq(jobFile.jobId, row.id),
      isNotNull(jobFile.digest),
    );
    const name = fileName(given);
    const digest = createHash("sha256").update(content).digest("hex");
    const [last] = await w.tx
      .select({ id: jobFile.id, name: jobFile.name, digest: jobFile.digest })
      .from(jobFile)
      .where(and(mine, eq(jobFile.name, name)))
      .orderBy(desc(jobFile.createdAt), desc(jobFile.id))
      .limit(1);
    if (last?.digest === digest) return { id: last.id, name: last.name };
    const [all] = await w.tx
      .select({ n: count(), size: sql<number>`coalesce(sum(${jobFile.size}), 0)::int` })
      .from(jobFile)
      .where(mine);
    if (all!.n >= MOST_AGENT_FILES || all!.size + content.length > MAX_AGENT_FILES)
      throw new ProtocolError(
        "invalid",
        `A job keeps up to ${MOST_AGENT_FILES} files and ${MAX_AGENT_FILES / 2 ** 20} MB of its agent.`,
      );
    const file = await keepFile(hub, w, row.id, name, content, digest).catch((error) => {
      throw error instanceof ShiftError ? new ProtocolError("invalid", error.message) : error;
    });
    await log(w, row, [{ type: "file", data: { ...file, size: content.length } }]);
    await w.notify("log", row.id, row.projectId);
    return file;
  });
