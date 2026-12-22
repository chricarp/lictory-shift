import type { Executor } from "../db/client.ts";

/** Why this project may not start work now, or null. Called when a node claims a job. */
export async function budgetProblem(
  _tx: Executor,
  _organizationId: string,
  _projectId: string,
): Promise<string | null> {
  return null;
}
