import {
  connectionAllowed,
  harnesses,
  providerFacts,
  type ModelWire,
  type ProjectPolicy,
} from "@lictory/shift-contracts";
import { and, eq } from "drizzle-orm";
import type { Executor } from "../db/client.ts";
import { gatewayKey, job, modelConnection, profile, type AttemptReason } from "../db/schema.ts";
import { hash, newSecret, ShiftError, type Actor, type Hub, type Write } from "./core.ts";
import { readSecret } from "./secrets.ts";

type Job = typeof job.$inferSelect;
type Profile = typeof profile.$inferSelect;
type Connection = typeof modelConnection.$inferSelect;

export const MODEL_SECRET = "model-connection";
export const GATEWAY_KEY = "shiftmodel";

/** The protocols this harness and this connection have in common. */
export const sharedWires = (profile: Pick<Profile, "harness">, wires: readonly ModelWire[]) =>
  wires.filter((w) => (harnesses[profile.harness].wires as readonly ModelWire[]).includes(w));

/** Why nothing can run with this profile, whoever asks, or null. */
export function profileProblem(
  profile: Pick<Profile, "name" | "harness" | "model" | "command" | "archivedAt">,
  connection: Connection | null,
): string | null {
  const { label, signIn } = harnesses[profile.harness];
  if (profile.archivedAt) return `The agent ${profile.name} is archived. Choose another.`;
  if (profile.harness === "acp" && !profile.command?.length)
    return `${profile.name} needs the command that starts its agent.`;
  if (!connection) return null;
  if (connection.removedAt)
    return `The model connection ${connection.name} was removed. Choose another for ${profile.name}.`;
  if (!connection.enabled) return `The model connection ${connection.name} is turned off.`;
  if (providerFacts[connection.provider].secret === "required" && !connection.secretId)
    return `The model connection ${connection.name} has no credential. Add it again.`;
  if (connection.provider === "harness-login")
    return signIn && connection.harness === profile.harness
      ? null
      : `${connection.name} signs in another agent than ${label}. Choose another connection.`;
  if (!sharedWires(profile, connection.wires).length)
    return `${label} cannot talk to ${connection.name}: they share no protocol. Choose another connection.`;
  if (profile.model === null) return `Choose a model of ${connection.name} for ${profile.name}.`;
  return connection.models.some((m) => m.id === profile.model)
    ? null
    : `${connection.name} has no model ${profile.model}. Add it there or choose another.`;
}

export const oneOwner = (connection: Connection) =>
  `${connection.name} is one person's own connection and only serves work they start themselves.`;

/**
 * Why this job may not use this model credential, or null. A person's own subscription serves only
 * work that person started, and restarted, themselves; schedules, issues, reviews and colleagues need
 * the company's. `policy` is the one the project runs under, or null when no project is chosen yet.
 */
export function credentialProblem(
  profile: Profile,
  connection: Connection | null,
  job: Pick<Job, "sourceKind" | "requestedBy" | "requestedByToken"> & {
    runBy?: string | null;
  },
  policy: ProjectPolicy | null,
): string | null {
  const problem = profileProblem(profile, connection);
  if (problem) return problem;
  if (policy && !connectionAllowed(policy, connection))
    return connection?.credentialKind === "person"
      ? "This project does not take people's own model connections. Choose another agent."
      : `This project may not use ${connection?.name ?? "the sign-in on the machine"}. Choose another agent, or ask a maintainer to allow it.`;
  if (connection?.credentialKind !== "person") return null;
  const owner = connection.ownerUserId;
  const own =
    owner !== null &&
    job.sourceKind === "person" &&
    job.requestedByToken === null &&
    job.requestedBy === owner &&
    job.runBy === owner;
  return own ? null : oneOwner(connection);
}

/** Refuses a colleague's instructions to a job that runs on someone's own subscription. */
export async function requireOwnCredential(
  tx: Executor,
  row: Pick<Job, "organizationId" | "profileId">,
  by: Actor,
): Promise<void> {
  const [found] = await tx
    .select({ connection: modelConnection })
    .from(profile)
    .innerJoin(modelConnection, eq(modelConnection.id, profile.connectionId))
    .where(and(eq(profile.id, row.profileId), eq(profile.organizationId, row.organizationId)));
  if (found?.connection.credentialKind !== "person") return;
  if (by.kind !== "person" || by.tokenId || by.id !== found.connection.ownerUserId)
    throw new ShiftError("conflict", oneOwner(found.connection));
}

export type ModelAccess = {
  gateway: {
    baseUrl: string;
    key: string;
    wires: Connection["wires"];
    hostsLimited: boolean;
  } | null;
  environment: Record<string, string>;
};
/**
 * Creates the attempt's way to its model. Runs in the claiming transaction, after `credentialProblem`
 * found nothing, so the key exists exactly when the attempt does.
 */
export async function grantModelAccess(
  hub: Pick<Hub, "config">,
  w: Write,
  input: {
    attemptId: string;
    jobId: string;
    reason: AttemptReason;
    hostsLimited: boolean;
    profile: Profile;
    connection: Connection | null;
  },
): Promise<ModelAccess> {
  const { profile, connection } = input;
  if (!connection) return { gateway: null, environment: {} };
  if (connection.provider === "harness-login") {
    const secret = await readSecret(
      w.tx,
      hub.config,
      w.organizationId,
      MODEL_SECRET,
      connection.secretId!,
    );
    return {
      gateway: null,
      environment: { [harnesses[profile.harness].signIn!.variable]: secret },
    };
  }
  const key = newSecret(GATEWAY_KEY);
  await w.tx.insert(gatewayKey).values({
    hash: hash(key),
    organizationId: w.organizationId,
    attemptId: input.attemptId,
    connectionId: connection.id,
    models: profile.model === null ? [] : [profile.model],
    hostsLimited: input.hostsLimited,
  });
  return {
    gateway: {
      baseUrl: `${hub.config.SHIFT_URL.replace(/\/+$/, "")}/gateway`,
      key,
      wires: sharedWires(profile, connection.wires),
      hostsLimited: input.hostsLimited,
    },
    environment: {},
  };
}
