import { codingTools, type AssignedAgent, type CodingTool } from "@lictory/shift-contracts";
import { and, eq, inArray } from "drizzle-orm";
import type { Executor } from "../db/client.ts";
import { modelConnection, agent, type AttemptReason } from "../db/schema.ts";
import { notFound, ShiftError, type Hub, type Write } from "./core.ts";
import { usable, type SignIns } from "./machine-sign-ins.ts";
import { grantModelAccess } from "./model-access.ts";

// Agents an agent may hand parts of its job to. Each reaches its own model through its own key, and
// all of them spend from the job's project.

export type Chosen = {
  agent: typeof agent.$inferSelect;
  connection: typeof modelConnection.$inferSelect | null;
};
export type Helper = AssignedAgent & { id: string; name: string };

async function named(tx: Executor, organizationId: string, ids: readonly string[]) {
  if (!ids.length) return [];
  const rows = await tx
    .select({ agent, connection: modelConnection })
    .from(agent)
    .leftJoin(modelConnection, eq(modelConnection.id, agent.connectionId))
    .where(and(eq(agent.organizationId, organizationId), inArray(agent.id, [...ids])));
  return ids.flatMap((id) => rows.filter((r) => r.agent.id === id));
}

/** Refuses helpers that could never work for this agent. `lead` is the connection it uses itself. */
export async function checkHelpers(
  w: Write,
  ids: readonly string[],
  lead: Chosen["connection"],
): Promise<void> {
  const found = await named(w.tx, w.organizationId, ids);
  if (found.length !== ids.length) throw notFound("agent");
  for (const { agent: p, connection: c } of found) {
    // One person's subscription serves only their own work, and anyone may start a shared agent.
    if (c?.credentialKind === "person" && c.ownerUserId !== lead?.ownerUserId)
      throw c.ownerUserId && lead?.credentialKind === "person"
        ? notFound("agent")
        : new ShiftError(
            "invalid",
            `${p.name} is one person's own agent. Only another agent of theirs can use it as a helper.`,
          );
    if (p.archivedAt)
      throw new ShiftError("invalid", `The agent ${p.name} is archived. Choose another.`);
  }
}

/** The helpers that can work in this attempt now, and why the others cannot. The job starts either way. */
export async function grantHelpers(
  hub: Pick<Hub, "config">,
  w: Write,
  input: {
    attemptId: string;
    jobId: string;
    reason: AttemptReason;
    hostsLimited: boolean;
    ids: readonly string[];
    /** The agents the machine has. */
    installed: readonly CodingTool[];
    problem: (helper: Chosen) => string | null;
    signIns: SignIns;
    /** The plan its lead uses. */
    plan: Chosen["connection"];
  },
): Promise<{ helpers: Helper[]; missing: { name: string; why: string }[]; plans: string[] }> {
  const helpers: Helper[] = [];
  const missing: { name: string; why: string }[] = [];
  // A coding tool reads one login, so everybody in a job who uses it shares that one.
  const plans = new Map(input.plan ? [[input.plan.codingTool, input.plan.id]] : []);
  const signInProblem = ({ agent: { codingTool }, connection }: Chosen) => {
    if (connection?.provider !== "plan") return null;
    const taken = plans.get(codingTool);
    if (taken === connection.id) return null;
    if (taken) return `This job already uses another ${codingTools[codingTool].plan!.label}.`;
    const signIn = input.signIns.find((s) => s.connectionId === connection.id);
    if (!usable(signIn)) return `This machine is not signed in to ${connection.name}.`;
    if (signIn!.busy) return `Another job on this machine uses ${connection.name}.`;
    plans.set(codingTool, connection.id);
    return null;
  };
  for (const chosen of await named(w.tx, w.organizationId, input.ids)) {
    const { id, name, codingTool, model, options } = chosen.agent;
    const why =
      input.problem(chosen) ??
      (input.installed.includes(codingTool) ? null : "This machine does not have its agent.") ??
      signInProblem(chosen);
    if (why) missing.push({ name, why });
    else
      helpers.push({
        id,
        name,
        harness: codingTool,
        model,
        options,
        ...(await grantModelAccess(hub, w, { ...input, ...chosen })),
      });
  }
  return { helpers, missing, plans: [...plans.values()] };
}
