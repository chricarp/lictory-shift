import { changeMachine } from "@lictory/shift-contracts";
import { eq, sql } from "drizzle-orm";
import { change } from "../db/schema.ts";
import { requireStep, type Write } from "./core.ts";
import type { JobRow } from "./jobs.ts";

export type Pushed = { branch: string; headSha: string; files: string[] };

/**
 * A node pushed the job's branch. In the same transaction the effect that follows is queued:
 * opening or updating the pull request, or telling Lictory, which opens its own.
 */
export async function recordPushed(w: Write, row: JobRow, pushed: Pushed): Promise<void> {
  const [current] = await w.tx.select().from(change).where(eq(change.jobId, row.id)).for("update");
  requireStep(changeMachine, current!.state, "push");
  await w.tx
    .update(change)
    .set({
      state: current!.state === "open" ? "open" : "pushed",
      headSha: pushed.headSha,
      files: pushed.files,
      problem: null,
      updatedAt: sql`now()`,
    })
    .where(eq(change.jobId, row.id));
  await w.enqueue(
    row.authority === "lictory" ? "lictory.pushed" : "change.publish",
    `pushed:${row.id}:${row.generation}:${pushed.headSha}`,
    { jobId: row.id, headSha: pushed.headSha },
  );
}
