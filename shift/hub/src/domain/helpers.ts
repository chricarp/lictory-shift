import type { AssignedAgent, Harness } from "@lictory/shift-contracts";
import { and, eq, inArray } from "drizzle-orm";
import type { Executor } from "../db/client.ts";
import { modelConnection, profile, type AttemptReason } from "../db/schema.ts";
import { notFound, ShiftError, type Hub, type Write } from "./core.ts";
import { grantModelAccess } from "./model-access.ts";

// Profiles an agent may hand parts of its job to. Each reaches its own model through its own key, and
// all of them spend from the job's project.

export type Chosen = {
  profile: typeof profile.$inferSelect;
  connection: typeof modelConnection.$inferSelect | null;
};
export type Helper = AssignedAgent & { id: string; name: string };

async function named(tx: Executor, organizationId: string, ids: readonly string[]) {
  if (!ids.length) return [];
  const rows = await tx
    .select({ profile, connection: modelConnection })
    .from(profile)
    .leftJoin(modelConnection, eq(modelConnection.id, profile.connectionId))
    .where(and(eq(profile.organizationId, organizationId), inArray(profile.id, [...ids])));
  return ids.flatMap((id) => rows.filter((r) => r.profile.id === id));
}

/** Refuses helpers that could never work for this profile. `lead` is the connection it uses itself. */
export async function checkHelpers(
  w: Write,
  ids: readonly string[],
  lead: Chosen["connection"],
): Promise<void> {
  const found = await named(w.tx, w.organizationId, ids);
  if (found.length !== ids.length) throw notFound("agent");
  for (const { profile: p, connection: c } of found) {
    // One person's subscription serves only their own work, and anyone may start a shared profile.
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
    installed: readonly Harness[];
    problem: (helper: Chosen) => string | null;
  },
): Promise<{ helpers: Helper[]; missing: { name: string; why: string }[] }> {
  const helpers: Helper[] = [];
  const missing: { name: string; why: string }[] = [];
  for (const chosen of await named(w.tx, w.organizationId, input.ids)) {
    const { id, name, harness, model, options, command } = chosen.profile;
    const why =
      input.problem(chosen) ??
      (harness === "acp" || input.installed.includes(harness)
        ? null
        : "This machine does not have its agent.");
    if (why) missing.push({ name, why });
    else
      helpers.push({
        id,
        name,
        harness,
        model,
        options,
        command,
        ...(await grantModelAccess(hub, w, { ...input, ...chosen })),
      });
  }
  return { helpers, missing };
}
