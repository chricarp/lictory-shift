import {
  projectEnvironment,
  secretsIn,
  type AssignedEnvironment,
  type McpServer,
  type ProjectEnvironmentView,
  type secretScopes,
} from "@lictory/shift-contracts/environment";
import { and, asc, eq } from "drizzle-orm";
import type { z } from "zod";
import type { Config } from "../config.ts";
import type { Executor } from "../db/client.ts";
import { agent, modelConnection, project, projectSecret } from "../db/schema.ts";
import { requireProject, type Principal, type ProjectRow } from "./access.ts";
import { notFound, ShiftError, type Hub, type Write } from "./core.ts";
import { withLease, type NodeRow } from "./leases.ts";
import { MODEL_SECRET } from "./model-access.ts";
import { manageProject } from "./projects.ts";
import { deleteSecret, readSecret, storeSecret } from "./secrets.ts";

// What a project's jobs find around the repository. Secret values go in and leave only for the node of an attempt.

const PURPOSE = "project-secret";
const target = (row: Pick<ProjectRow, "id" | "name">) => ({
  kind: "project",
  id: row.id,
  name: row.name,
});
const secretsOf = (tx: Executor, row: Pick<ProjectRow, "id" | "organizationId">) =>
  tx
    .select()
    .from(projectSecret)
    .where(
      and(
        eq(projectSecret.projectId, row.id),
        eq(projectSecret.organizationId, row.organizationId),
      ),
    )
    .orderBy(asc(projectSecret.name));
const values = (server: McpServer) =>
  "url" in server
    ? [server.url, ...Object.values(server.headers)]
    : [...server.command, ...Object.values(server.environment)];

/** An MCP server is the agent's, so what it needs has to be the agent's too. */
async function checkServers(tx: Executor, row: ProjectRow, servers: Record<string, McpServer>) {
  const known = new Map((await secretsOf(tx, row)).map((s) => [s.name, s.scope]));
  for (const [name, server] of Object.entries(servers))
    for (const wanted of values(server).flatMap(secretsIn))
      if (known.get(wanted) !== "agent")
        throw new ShiftError(
          "invalid",
          known.has(wanted)
            ? `The MCP server ${name} uses ${wanted}, which only setup can read. Let the agent read it, too.`
            : `The MCP server ${name} uses ${wanted}. Add this secret first.`,
        );
}

export async function readEnvironment(
  hub: Hub,
  principal: Principal,
  projectId: string,
): Promise<ProjectEnvironmentView> {
  const row = await requireProject(hub.db, principal, projectId, "manageProject");
  return {
    ...projectEnvironment.parse(row.environment),
    secrets: (await secretsOf(hub.db, row)).map((s) => ({
      name: s.name,
      scope: s.scope,
      updatedAt: s.updatedAt.toISOString(),
    })),
  };
}

const manage = (
  hub: Hub,
  principal: Principal,
  id: string,
  run: (w: Write, row: ProjectRow) => Promise<{ action: string; detail: object }>,
) =>
  manageProject(hub, principal, id, async (w, row, by) => {
    const { action, detail } = await run(w, row);
    await w.audit(by, action, target(row), detail as Record<string, unknown>);
  });

export const saveEnvironment = (
  hub: Hub,
  principal: Principal,
  id: string,
  raw: z.input<typeof projectEnvironment>,
): Promise<void> => {
  const environment = projectEnvironment.parse(raw);
  return manage(hub, principal, id, async (w, row) => {
    await checkServers(w.tx, row, environment.mcpServers);
    await w.tx
      .update(project)
      .set({ environment })
      .where(and(eq(project.id, id), eq(project.organizationId, w.organizationId)));
    const { image, services, mcpServers, skills } = environment;
    return {
      action: "project.environment",
      detail: {
        image,
        services: services.map((s) => s.image ?? s.kind),
        mcpServers: Object.keys(mcpServers),
        skills: skills.map((s) => s.name),
      },
    };
  });
};

const requireUnused = (row: ProjectRow, name: string) => {
  const { mcpServers } = projectEnvironment.parse(row.environment);
  const user = Object.entries(mcpServers).find(([, server]) =>
    values(server).flatMap(secretsIn).includes(name),
  );
  if (user)
    throw new ShiftError("conflict", `The MCP server ${user[0]} uses ${name}. Change it first.`);
};
export const putProjectSecret = (
  hub: Hub,
  principal: Principal,
  id: string,
  name: string,
  { value, scope }: { value?: string | undefined; scope: (typeof secretScopes)[number] },
): Promise<void> =>
  manage(hub, principal, id, async (w, row) => {
    const before = (await secretsOf(w.tx, row)).find((s) => s.name === name);
    if (!value && !before) throw new ShiftError("invalid", `Enter the value of ${name}.`);
    if (scope === "setup" && before?.scope === "agent") requireUnused(row, name);
    // Reading it needs the value: whoever may not see it cannot hand it to the agent either.
    if (scope === "agent" && before?.scope === "setup" && !value)
      throw new ShiftError("invalid", `Enter the value of ${name} again to let the agent read it.`);
    const secretId = value
      ? await storeSecret(w.tx, hub.config, w.organizationId, PURPOSE, value)
      : before!.secretId;
    const next = { scope, secretId, updatedAt: new Date() };
    await w.tx
      .insert(projectSecret)
      .values({ projectId: id, organizationId: w.organizationId, name, ...next })
      .onConflictDoUpdate({ target: [projectSecret.projectId, projectSecret.name], set: next });
    if (value && before) await deleteSecret(w.tx, w.organizationId, before.secretId);
    return { action: "project.secret_set", detail: { name, scope, valueChanged: !!value } };
  });
export const deleteProjectSecret = (
  hub: Hub,
  principal: Principal,
  id: string,
  name: string,
): Promise<void> =>
  manage(hub, principal, id, async (w, row) => {
    requireUnused(row, name);
    const [gone] = await w.tx
      .delete(projectSecret)
      .where(
        and(
          eq(projectSecret.projectId, id),
          eq(projectSecret.organizationId, w.organizationId),
          eq(projectSecret.name, name),
        ),
      )
      .returning();
    if (!gone) throw notFound("secret");
    await deleteSecret(w.tx, w.organizationId, gone.secretId);
    return { action: "project.secret_delete", detail: { name } };
  });

/** For an attempt only. */
export async function assignEnvironment(
  tx: Executor,
  config: Config,
  row: ProjectRow,
): Promise<AssignedEnvironment> {
  const secrets = [];
  for (const { name, scope, secretId } of await secretsOf(tx, row))
    secrets.push({
      name,
      scope,
      value: await readSecret(tx, config, row.organizationId, PURPOSE, secretId),
    });
  return { ...projectEnvironment.parse(row.environment), trusted: [], secrets };
}

/**
 * The secrets that an attempt was given, by name, for its node after a crash: it takes the work out of
 * the sandbox and has to know what must not leave the machine in it.
 */
export const secretsAgain = (
  hub: Hub,
  by: NodeRow,
  lease: { attemptId: string; leaseToken: string },
): Promise<{ name: string; value: string }[]> =>
  withLease(hub, by, lease, async (w, row) => {
    const [found] = await w.tx
      .select({ project, connection: modelConnection })
      .from(project)
      .leftJoin(agent, and(eq(agent.id, row.agentId!), eq(agent.organizationId, w.organizationId)))
      .leftJoin(
        modelConnection,
        and(
          eq(modelConnection.id, agent.connectionId),
          eq(modelConnection.organizationId, w.organizationId),
        ),
      )
      .where(and(eq(project.id, row.projectId), eq(project.organizationId, w.organizationId)));
    const { secrets } = await assignEnvironment(w.tx, hub.config, found!.project);
    const signIn = found!.connection;
    // Every other connection's key stays in the hub.
    if (signIn?.provider === "coding-tool-login" && signIn.secretId)
      secrets.push({
        name: "SIGN_IN",
        scope: "agent",
        value: await readSecret(w.tx, hub.config, w.organizationId, MODEL_SECRET, signIn.secretId),
      });
    return secrets.map(({ name, value }) => ({ name, value }));
  });
