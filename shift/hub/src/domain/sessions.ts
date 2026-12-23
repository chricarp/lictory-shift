import type { sessionRequest } from "@lictory/shift-contracts/node-protocol";
import { and, eq, sql } from "drizzle-orm";
import type { z } from "zod";
import { jobSession } from "../db/schema.ts";
import type { Hub, Write } from "./core.ts";
import type { JobRow } from "./jobs.ts";
import { ProtocolError, withLease, type NodeRow } from "./leases.ts";
import { purposes, seal, unseal } from "./secrets.ts";

// The agents' own files of their conversations, so a later attempt goes on where this one was. They
// hold whatever the agents saw. Nobody but the job's next attempt reads them.

const PURPOSE = purposes.session;
const of = (w: Write, row: JobRow) =>
  and(eq(jobSession.organizationId, w.organizationId), eq(jobSession.jobId, row.id));

export const keepSession = (
  hub: Hub,
  by: NodeRow,
  attemptId: string,
  { leaseToken, inputSeq }: z.output<typeof sessionRequest>,
  archive: Buffer,
) =>
  withLease(hub, by, { attemptId, leaseToken }, async (w, row) => {
    if (!archive.length) return void (await w.tx.delete(jobSession).where(of(w, row)));
    if (!row.profileId) return;
    const values = {
      attemptId,
      profileId: row.profileId,
      inputSeq,
      archive: seal(hub.config, w.organizationId, row.id, PURPOSE, archive),
      createdAt: sql`now()`,
    };
    await w.tx
      .insert(jobSession)
      .values({ jobId: row.id, organizationId: w.organizationId, ...values })
      .onConflictDoUpdate({ target: jobSession.jobId, set: values });
  });

/** Up to where the kept conversations know what people said. Null: there are none for this agent. */
export async function sessionKnows(w: Write, row: JobRow): Promise<number | null> {
  const [kept] = await w.tx
    .select({ inputSeq: jobSession.inputSeq, profileId: jobSession.profileId })
    .from(jobSession)
    .where(of(w, row));
  return kept && kept.profileId === row.profileId ? kept.inputSeq : null;
}

export const readSession = (
  hub: Hub,
  by: NodeRow,
  lease: { attemptId: string; leaseToken: string },
): Promise<Buffer> =>
  withLease(hub, by, lease, async (w, row) => {
    const [kept] = await w.tx.select().from(jobSession).where(of(w, row));
    if (!kept || kept.profileId !== row.profileId)
      throw new ProtocolError("invalid", "Nothing is kept for this agent.");
    try {
      return unseal(hub.config, w.organizationId, row.id, PURPOSE, kept.archive);
    } catch {
      // Another key, and no way back. The next attempt starts from the job's log.
      throw new ProtocolError("invalid", "What was kept cannot be opened with today's key.");
    }
  });
