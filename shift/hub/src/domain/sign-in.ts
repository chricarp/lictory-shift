import type { Wait } from "@lictory/shift-contracts/causes";
import { and, eq, inArray } from "drizzle-orm";
import { agent, attempt, modelConnection } from "../db/schema.ts";
import { closeBreaker, reportFailure } from "./breaker.ts";
import type { Hub, Write } from "./core.ts";
import { endSignIn } from "./machine-sign-ins.ts";

// A coding tool that signs in by itself goes past the gateway, so only the agent can say that it was
// refused. A token is refused everywhere, a plan only on the machine that is signed in to it.

/** The coding tool's own sign-in that an agent uses. */
async function ownSignIn(w: Write, agentId: string | null) {
  const [found] = await w.tx
    .select({ id: modelConnection.id, provider: modelConnection.provider })
    .from(agent)
    .innerJoin(modelConnection, eq(modelConnection.id, agent.connectionId))
    .where(
      and(
        eq(agent.id, agentId ?? ""),
        eq(agent.organizationId, w.organizationId),
        inArray(modelConnection.provider, ["plan", "tool-token"]),
      ),
    );
  return (
    found && {
      plan: found.provider === "plan",
      service: { organizationId: w.organizationId, kind: "model" as const, key: found.id },
    }
  );
}
/** Its vendor refused it. Returns what the attempt has to blame, if anything of ours. */
export async function signInRefused(
  hub: Pick<Hub, "config">,
  w: Write,
  held: { id: string; nodeId: string },
  agentId: string | null,
  text: string,
): Promise<Wait | null> {
  const found = await ownSignIn(w, agentId);
  if (!found) return null;
  const { service, plan } = found;
  const trouble: Wait = {
    on: plan ? "sign_in" : "provider",
    text,
    since: new Date().toISOString(),
    connectionId: service.key,
  };
  await w.tx
    .update(attempt)
    .set({ trouble })
    .where(and(eq(attempt.id, held.id), eq(attempt.organizationId, w.organizationId)));
  if (plan) {
    await endSignIn(w, held.nodeId, service.key, text);
    return trouble;
  }
  await reportFailure(w.tx, hub.config, service, { cause: "provider", text, sure: true });
  await w.notify("settings", service.key);
  return trouble;
}
/** A turn of the agent ended well. */
export async function signInWorked(w: Write, attemptId: string, agentId: string | null) {
  const found = await ownSignIn(w, agentId);
  if (!found) return;
  await w.tx
    .update(attempt)
    .set({ trouble: null })
    .where(and(eq(attempt.id, attemptId), eq(attempt.organizationId, w.organizationId)));
  await closeBreaker(w, "model", found.service.key);
}
