import {
  connectionAllowed,
  codingTools,
  pastGateway,
  providerFacts,
  type ModelWire,
  type ProjectPolicy,
} from "@lictory/shift-contracts";
import { and, eq } from "drizzle-orm";
import type { Executor } from "../db/client.ts";
import { gatewayKey, job, modelConnection, agent, type AttemptReason } from "../db/schema.ts";
import { hash, newSecret, ShiftError, type Actor, type Hub, type Write } from "./core.ts";
import type { SignIns } from "./machine-sign-ins.ts";
import { readSecret } from "./secrets.ts";

type Job = typeof job.$inferSelect;
type Agent = typeof agent.$inferSelect;
type Connection = typeof modelConnection.$inferSelect;

export const MODEL_SECRET = "model-connection";
export const GATEWAY_KEY = "shiftmodel";

/** The protocols this coding tool and this connection have in common. */
export const sharedWires = (agent: Pick<Agent, "codingTool">, wires: readonly ModelWire[]) =>
  wires.filter((w) => (codingTools[agent.codingTool].wires as readonly ModelWire[]).includes(w));

/** Why nothing can run with this agent, whoever asks, or null. */
export function agentProblem(
  agent: Pick<Agent, "name" | "codingTool" | "model" | "archivedAt">,
  connection: Connection | null,
): string | null {
  const { label } = codingTools[agent.codingTool];
  if (agent.archivedAt) return `The agent ${agent.name} is archived. Choose another.`;
  if (!connection) return null;
  if (connection.removedAt)
    return `The model connection ${connection.name} was removed. Choose another for ${agent.name}.`;
  if (!connection.enabled) return `The model connection ${connection.name} is turned off.`;
  if (providerFacts[connection.provider].secret === "required" && !connection.secretId)
    return `The model connection ${connection.name} has no credential. Add it again.`;
  if (pastGateway(connection.provider))
    return connection.codingTool === agent.codingTool
      ? null
      : `${connection.name} signs in another agent than ${label}. Choose another connection.`;
  if (!sharedWires(agent, connection.wires).length)
    return `${label} cannot talk to ${connection.name}: they share no protocol. Choose another connection.`;
  if (agent.model === null) return `Choose a model of ${connection.name} for ${agent.name}.`;
  return connection.models.some((m) => m.id === agent.model)
    ? null
    : `${connection.name} has no model ${agent.model}. Add it there or choose another.`;
}

export const oneOwner = (connection: Connection) =>
  `${connection.name} is one person's own connection and only serves work they start themselves.`;

/**
 * Why this job may not use this model credential, or null. A person's own subscription serves only
 * work that person started, and restarted, themselves; schedules, issues, reviews and colleagues need
 * the company's. `policy` is the one the project runs under, or null when no project is chosen yet.
 */
export function credentialProblem(
  agent: Agent,
  connection: Connection | null,
  job: Pick<Job, "sourceKind" | "requestedBy" | "requestedByToken"> & {
    runBy?: string | null;
  },
  policy: ProjectPolicy | null,
): string | null {
  const problem = agentProblem(agent, connection);
  if (problem) return problem;
  if (policy && !connectionAllowed(policy, connection))
    return connection?.credentialKind === "person"
      ? "This project does not take people's own model connections. Choose another agent."
      : `This project may not use ${connection?.name ?? "the sign-in on the machine"}. Choose another agent, or ask a maintainer to allow it.`;
  if (connection?.credentialKind !== "person") return null;
  const owner = connection.ownerUserId;
  const own =
    owner !== null &&
    ["person", "pull"].includes(job.sourceKind) &&
    job.requestedByToken === null &&
    job.requestedBy === owner &&
    job.runBy === owner;
  return own ? null : oneOwner(connection);
}

/** Whether someone may instruct an agent on this connection. Nobody instructs a colleague's own subscription. */
export const mayInstruct = (connection: Connection | null, by: Actor) =>
  connection?.credentialKind !== "person" ||
  (by.kind === "person" && !by.tokenId && by.id === connection.ownerUserId);
/** Refuses a colleague's instructions to a job that runs on someone's own subscription. */
export async function requireOwnCredential(
  tx: Executor,
  row: Pick<Job, "organizationId" | "agentId">,
  by: Actor,
): Promise<void> {
  const [found] = await tx
    .select({ connection: modelConnection })
    .from(agent)
    .innerJoin(modelConnection, eq(modelConnection.id, agent.connectionId))
    .where(and(eq(agent.id, row.agentId), eq(agent.organizationId, row.organizationId)));
  if (found && !mayInstruct(found.connection, by))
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
  signIn?: { connectionId: string; serial: string };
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
    agent: Agent;
    connection: Connection | null;
    /** Those of the machine, which has the one of this plan. */
    signIns: SignIns;
  },
): Promise<ModelAccess> {
  const { agent, connection } = input;
  if (!connection) return { gateway: null, environment: {} };
  if (connection.provider === "plan") {
    const { serial } = input.signIns.find((s) => s.connectionId === connection.id)!;
    return { gateway: null, environment: {}, signIn: { connectionId: connection.id, serial } };
  }
  if (connection.provider === "tool-token") {
    const secret = await readSecret(
      w.tx,
      hub.config,
      w.organizationId,
      MODEL_SECRET,
      connection.secretId!,
    );
    return {
      gateway: null,
      environment: { [codingTools[agent.codingTool].token!.variable]: secret },
    };
  }
  const key = newSecret(GATEWAY_KEY);
  await w.tx.insert(gatewayKey).values({
    hash: hash(key),
    organizationId: w.organizationId,
    attemptId: input.attemptId,
    connectionId: connection.id,
    models: agent.model === null ? [] : [agent.model],
    hostsLimited: input.hostsLimited,
  });
  return {
    gateway: {
      baseUrl: `${hub.config.SHIFT_URL.replace(/\/+$/, "")}/gateway`,
      key,
      wires: sharedWires(agent, connection.wires),
      hostsLimited: input.hostsLimited,
    },
    environment: {},
  };
}
