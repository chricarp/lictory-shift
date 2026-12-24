import { modelConnectionInput, agentInput } from "@lictory/shift-contracts";
import { z } from "zod";
import { requireCan } from "../domain/access.ts";
import { checkConnection, connectModels } from "../domain/checks.ts";
import {
  createAgent,
  discoverModels,
  listConnections,
  listAgents,
  readConnection,
  readAgent,
  removeConnection,
  requireConnection,
  setConnectionEnabled,
  setAgentArchived,
  updateConnection,
  updateAgent,
} from "../domain/models.ts";
import { listPlans, signOut } from "../domain/machine-sign-ins.ts";
import { body, done, query, router } from "./kit.ts";

export const models = router()
  .get("/model-connections", async (c) => {
    if (c.var.principal.token) requireCan(c.var.principal, "manageConnections");
    return c.json({ connections: await listConnections(c.var.hub, c.var.principal) });
  })
  .post("/model-connections", body(modelConnectionInput), async (c) => {
    return c.json(await connectModels(c.var.hub, c.var.principal, c.req.valid("json")), 201);
  })
  .get("/model-connections/:id", async (c) =>
    c.json(await readConnection(c.var.hub, c.var.principal, c.req.param("id"))),
  )
  .put("/model-connections/:id", body(modelConnectionInput), async (c) => {
    const { hub, principal } = c.var;
    await updateConnection(hub, principal, c.req.param("id"), c.req.valid("json"));
    await checkConnection(hub, principal, c.req.param("id"));
    return c.json(await readConnection(hub, principal, c.req.param("id")));
  })
  .delete("/model-connections/:id", async (c) => {
    await removeConnection(c.var.hub, c.var.principal, c.req.param("id"));
    return c.json(done);
  })
  .get("/model-connections/:id/models", async (c) =>
    c.json({ models: await discoverModels(c.var.hub, c.var.principal, c.req.param("id")) }),
  )
  .post("/model-connections/:id/test", async (c) => {
    const { hub, principal } = c.var;
    const id = c.req.param("id");
    await requireConnection(hub.db, principal, id, "test");
    await checkConnection(hub, principal, id);
    return c.json(await readConnection(hub, principal, id));
  })
  .post(
    "/model-connections/:id/steps",
    body(z.object({ step: z.enum(["enable", "disable"]) })),
    async (c) => {
      const enabled = c.req.valid("json").step === "enable";
      await setConnectionEnabled(c.var.hub, c.var.principal, c.req.param("id"), enabled);
      return c.json(done);
    },
  )
  .get("/sign-ins", async (c) => c.json({ plans: await listPlans(c.var.hub, c.var.principal) }))
  .post(
    "/sign-ins/:id/sign-out",
    // Without a machine: everywhere.
    body(z.object({ machineId: z.string().optional() })),
    async (c) => {
      const { hub, principal } = c.var;
      await signOut(hub, principal, c.req.param("id"), c.req.valid("json").machineId);
      return c.json(done);
    },
  )
  .get(
    "/agents",
    query(
      z.object({
        projectId: z.string().optional(),
        scheduled: z.stringbool().optional(),
        archived: z.stringbool().optional(),
      }),
    ),
    async (c) =>
      c.json({
        agents: await listAgents(
          c.var.hub,
          c.var.principal,
          c.req.valid("query").archived,
          c.req.valid("query").projectId,
          c.req.valid("query").scheduled,
        ),
      }),
  )
  .post("/agents", body(agentInput), async (c) => {
    const { hub, principal } = c.var;
    const id = await createAgent(hub, principal, c.req.valid("json"));
    return c.json(await readAgent(hub, principal, id), 201);
  })
  .get("/agents/:id", async (c) =>
    c.json(await readAgent(c.var.hub, c.var.principal, c.req.param("id"))),
  )
  .put("/agents/:id", body(agentInput), async (c) => {
    const { hub, principal } = c.var;
    await updateAgent(hub, principal, c.req.param("id"), c.req.valid("json"));
    return c.json(await readAgent(hub, principal, c.req.param("id")));
  })
  .post(
    "/agents/:id/steps",
    body(z.object({ step: z.enum(["archive", "restore"]) })),
    async (c) => {
      const archived = c.req.valid("json").step === "archive";
      await setAgentArchived(c.var.hub, c.var.principal, c.req.param("id"), archived);
      return c.json(done);
    },
  );
