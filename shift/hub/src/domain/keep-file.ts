import { fileName, MAX_FILE, MAX_JOB_FILES, type JobFile } from "@lictory/shift-contracts/files";
import { and, eq, sql } from "drizzle-orm";
import { jobFile } from "../db/schema.ts";
import { newId, ShiftError, type Hub, type Write } from "./core.ts";
import { purposes, seal } from "./secrets.ts";

/** Keeps a file with a job that the caller holds locked, or has just made. */
export async function keepFile(
  hub: Hub,
  w: Write,
  jobId: string,
  given: string,
  content: Buffer,
  digest: string | null = null,
): Promise<JobFile> {
  if (!content.length) throw new ShiftError("invalid", `${fileName(given)} is empty.`);
  if (content.length > MAX_FILE)
    throw new ShiftError("invalid", `Send files up to ${MAX_FILE / 2 ** 20} MB each.`);
  const [held] = await w.tx
    .select({ size: sql<number>`coalesce(sum(${jobFile.size}), 0)::int` })
    .from(jobFile)
    .where(and(eq(jobFile.organizationId, w.organizationId), eq(jobFile.jobId, jobId)));
  if (held!.size + content.length > MAX_JOB_FILES)
    throw new ShiftError(
      "invalid",
      `This job's files would take more than ${MAX_JOB_FILES / 2 ** 20} MB. Put them in the repository instead.`,
    );
  const file = { id: newId("fil"), name: fileName(given) };
  await w.tx.insert(jobFile).values({
    ...file,
    organizationId: w.organizationId,
    jobId,
    size: content.length,
    digest,
    content: seal(hub.config, w.organizationId, file.id, purposes.file, content),
  });
  return file;
}
