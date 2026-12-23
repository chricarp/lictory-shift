import type { Wait } from "@lictory/shift-contracts/causes";
import { and, eq } from "drizzle-orm";
import { agent, attempt, modelConnection } from "../db/schema.ts";
import { closeBreaker, reportFailure } from "./breaker.ts";
import type { Hub, Write } from "./core.ts";

// A coding tool's own sign-in goes past the gateway, so only the agent can say that it was refused.

/** The coding tool's own sign-in that an agent uses. */
async function ownSignIn(w: Write, agentId: string | null) {
  const [found] = await w.tx
    .select({ id: modelConnection.id })
    .from(agent)
    .innerJoin(modelConnection, eq(modelConnection.id, agent.connectionId))
    .where(
      and(
        eq(agent.id, agentId ?? ""),
        eq(agent.organizationId, w.organizationId),
        eq(modelConnection.provider, "coding-tool-login"),
      ),
    );
  return found && { organizationId: w.organizationId, kind: "model" as const, key: found.id };
}
/** Its vendor refused it. Returns what the attempt has to blame, if anything of ours. */
export async function signInRefused(
  hub: Pick<Hub, "config">,
  w: Write,
  attemptId: string,
  agentId: string | null,
  text: string,
): Promise<Wait | null> {
  const service = await ownSignIn(w, agentId);
  if (!service) return null;
  const trouble: Wait = {
    on: "provider",
    text,
    since: new Date().toISOString(),
    connectionId: service.key,
  };
  await w.tx
    .update(attempt)
    .set({ trouble })
    .where(and(eq(attempt.id, attemptId), eq(attempt.organizationId, w.organizationId)));
  await reportFailure(w.tx, hub.config, service, { cause: "provider", text, sure: true });
  await w.notify("settings", service.key);
  return trouble;
}
/** A turn of the agent ended well. */
export async function signInWorked(w: Write, attemptId: string, agentId: string | null) {
  const service = await ownSignIn(w, agentId);
  if (!service) return;
  await w.tx
    .update(attempt)
    .set({ trouble: null })
    .where(and(eq(attempt.id, attemptId), eq(attempt.organizationId, w.organizationId)));
  await closeBreaker(w, "model", service.key);
}
