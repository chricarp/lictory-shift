import { modelConnectionInput, profileInput } from "@lictory/shift-contracts";
import { z } from "zod";
import { requireCan } from "../domain/access.ts";
import { checkConnection } from "../domain/checks.ts";
import {
  createConnection,
  createProfile,
  discoverModels,
  listConnections,
  listProfiles,
  readConnection,
  readProfile,
  removeConnection,
  requireConnection,
  setConnectionEnabled,
  setProfileArchived,
  updateConnection,
  updateProfile,
} from "../domain/models.ts";
import { body, done, query, router } from "./kit.ts";

export const models = router()
  .get("/model-connections", async (c) => {
    if (c.var.principal.token) requireCan(c.var.principal, "manageConnections");
    return c.json({ connections: await listConnections(c.var.hub, c.var.principal) });
  })
  .post("/model-connections", body(modelConnectionInput), async (c) => {
    const { hub, principal } = c.var;
    const id = await createConnection(hub, principal, c.req.valid("json"));
    await checkConnection(hub, principal, id);
    return c.json(await readConnection(hub, principal, id), 201);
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
  .get(
    "/profiles",
    query(
      z.object({
        projectId: z.string().optional(),
        scheduled: z.stringbool().optional(),
        archived: z.stringbool().optional(),
      }),
    ),
    async (c) =>
      c.json({
        profiles: await listProfiles(
          c.var.hub,
          c.var.principal,
          c.req.valid("query").archived,
          c.req.valid("query").projectId,
          c.req.valid("query").scheduled,
        ),
      }),
  )
  .post("/profiles", body(profileInput), async (c) => {
    const { hub, principal } = c.var;
    const id = await createProfile(hub, principal, c.req.valid("json"));
    return c.json(await readProfile(hub, principal, id), 201);
  })
  .get("/profiles/:id", async (c) =>
    c.json(await readProfile(c.var.hub, c.var.principal, c.req.param("id"))),
  )
  .put("/profiles/:id", body(profileInput), async (c) => {
    const { hub, principal } = c.var;
    await updateProfile(hub, principal, c.req.param("id"), c.req.valid("json"));
    return c.json(await readProfile(hub, principal, c.req.param("id")));
  })
  .post(
    "/profiles/:id/steps",
    body(z.object({ step: z.enum(["archive", "restore"]) })),
    async (c) => {
      const archived = c.req.valid("json").step === "archive";
      await setProfileArchived(c.var.hub, c.var.principal, c.req.param("id"), archived);
      return c.json(done);
    },
  );
