import { liveAttemptStates } from "@lictory/shift-contracts";
import { and, eq, gt, inArray, isNotNull, sql } from "drizzle-orm";
import { job, attempt, project, lictorySession as session } from "../db/schema.ts";
import { type Hub } from "../domain/core.ts";
import { gitCredential } from "../hosts/credentials.ts";
import { gitTicket, proxyGit } from "../hosts/git.ts";
import { sessionGit } from "./sessions.ts";

// A Lictory git grant can outlive both leases. Keep it on the hub and give the
// supervisor a ticket for just one service on the current upstream assignment.
export function ticket(hub: Hub, org: string, attemptId: string, purpose: "read" | "publish") {
  return gitTicket(hub, org, "lictory:" + attemptId, attemptId, purpose);
}

export async function serveRepository(hub: Hub, org: string, attemptId: string, req: Request) {
  return proxyGit(hub, org, "lictory:" + attemptId, req, async (id, purpose) => {
    if (id !== attemptId) return null;
    const [binding] = await hub.db
      .select({ project, session, jobId: job.id, branch: job.branch })
      .from(session)
      .innerJoin(
        job,
        and(eq(job.organizationId, org), eq(job.id, session.jobId), eq(job.authority, "lictory")),
      )
      .innerJoin(
        project,
        and(
          eq(project.id, job.projectId),
          eq(project.organizationId, org),
          eq(project.lictoryConnectionId, session.connectionId),
        ),
      )
      .innerJoin(
        attempt,
        and(
          eq(attempt.organizationId, org),
          eq(attempt.jobId, job.id),
          eq(attempt.generation, job.generation),
        ),
      )
      .where(
        and(
          eq(session.organizationId, org),
          isNotNull(session.leaseId),
          gt(session.expiresAt, sql`clock_timestamp()`),
          eq(attempt.id, attemptId),
          inArray(attempt.state, [...liveAttemptStates]),
          gt(attempt.leaseExpiresAt, sql`clock_timestamp()`),
        ),
      );
    if (!binding) return null;
    const credential = binding.session.gitId
      ? await sessionGit(hub, binding.session)
      : await gitCredential(hub, binding.project, purpose);
    const authorization = credential
      ? "Basic " + Buffer.from(credential.username + ":" + credential.password).toString("base64")
      : undefined;
    const clone = binding.project.cloneUrl.replace(/\/$/, "");
    return {
      jobId: binding.jobId,
      branch: binding.branch,
      remote: { authorization, url: clone.endsWith(".git") ? clone : clone + ".git" },
    };
  });
}
