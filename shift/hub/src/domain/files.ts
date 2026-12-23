import type { JobFile } from "@lictory/shift-contracts/files";
import { and, eq } from "drizzle-orm";
import { job, jobFile, project } from "../db/schema.ts";
import { readableProjects, type Principal } from "./access.ts";
import { notFound, type Hub } from "./core.ts";
import { keepFile } from "./keep-file.ts";
import { steer } from "./jobs.ts";
import { ProtocolError, withLease, type NodeRow } from "./leases.ts";
import { purposes, unseal } from "./secrets.ts";

// What people send along with a message. It goes with the job's other details.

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
