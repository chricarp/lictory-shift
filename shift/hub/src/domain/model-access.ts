import type { AttemptReason, job, modelConnection, profile } from "../db/schema.ts";
import type { Hub, Write } from "./core.ts";

type Job = typeof job.$inferSelect;
type Profile = typeof profile.$inferSelect;
type Connection = typeof modelConnection.$inferSelect;

/**
 * Why this job may not use this model credential, or null. A person's own subscription serves only
 * work that person started themselves; schedules, issues, reviews and colleagues need the company's.
 */
export function credentialProblem(
  profile: Profile,
  connection: Connection | null,
  job: Pick<Job, "sourceKind" | "requestedBy" | "requestedByToken">,
): string | null {
  if (profile.archivedAt) return `The profile ${profile.name} is archived. Choose another.`;
  if (!connection) return null;
  if (!connection.enabled) return `The model connection ${connection.name} is turned off.`;
  if (connection.credentialKind !== "person") return null;
  const own =
    job.sourceKind === "person" &&
    job.requestedBy !== null &&
    job.requestedBy === connection.ownerUserId;
  return own
    ? null
    : `${connection.name} is one person's subscription and only serves work they start themselves.`;
}

export type ModelAccess = {
  gateway: { baseUrl: string; key: string; wires: Connection["wires"] } | null;
  environment: Record<string, string>;
};
/** Creates the attempt's way to its model. Runs in the claiming transaction. */
export async function grantModelAccess(
  _hub: Pick<Hub, "config">,
  _w: Write,
  _input: {
    attemptId: string;
    jobId: string;
    reason: AttemptReason;
    profile: Profile;
    connection: Connection | null;
  },
): Promise<ModelAccess> {
  return { gateway: null, environment: {} };
}
