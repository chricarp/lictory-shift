import { fileName, MAX_JOB_FILES, type JobFile } from "@lictory/shift-contracts/files";
import { and, eq, sql } from "drizzle-orm";
import { job, jobFile, project } from "../db/schema.ts";
import { readableProjects, type Principal } from "./access.ts";
import { newId, notFound, ShiftError, type Hub } from "./core.ts";
import { steer } from "./jobs.ts";
import { ProtocolError, withLease, type NodeRow } from "./leases.ts";
import { purposes, seal, unseal } from "./secrets.ts";

// What people send along with a message. It goes with the job's other details.

const PURPOSE = purposes.file;

export const addFile = (
  hub: Hub,
  principal: Principal,
  jobId: string,
  given: string,
  content: Buffer,
): Promise<JobFile> =>
  steer(hub, principal, jobId, async (w, row) => {
    if (!content.length) throw new ShiftError("invalid", "This file is empty.");
    const [held] = await w.tx
      .select({ size: sql<number>`coalesce(sum(${jobFile.size}), 0)::int` })
      .from(jobFile)
      .where(and(eq(jobFile.organizationId, w.organizationId), eq(jobFile.jobId, row.id)));
    if (held!.size + content.length > MAX_JOB_FILES)
      throw new ShiftError(
        "invalid",
        `This job's files would take more than ${MAX_JOB_FILES / 2 ** 20} MB. Put them in the repository instead.`,
      );
    const file = { id: newId("fil"), name: fileName(given) };
    await w.tx.insert(jobFile).values({
      ...file,
      organizationId: w.organizationId,
      jobId: row.id,
      size: content.length,
      content: seal(hub.config, w.organizationId, file.id, PURPOSE, content),
    });
    return file;
  });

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
