import { connectLictory, enrollment, mapLictoryProject } from "@lictory/shift-contracts/lictory";
import { disconnect, enroll, listConnections, mapProject } from "../lictory/connections.ts";
import { serveRepository } from "../lictory/git.ts";
import { body, done, router } from "./kit.ts";

export const lictory = router()
  .basePath("/lictory/connections")
  .get("/", async (c) => c.json({ connections: await listConnections(c.var.hub, c.var.principal) }))
  .post("/", body(connectLictory), async (c) =>
    c.json(await enroll(c.var.hub, c.var.principal, c.req.valid("json")), 201),
  )
  .post("/:id/reconnect", body(enrollment), async (c) =>
    c.json(
      await enroll(c.var.hub, c.var.principal, { id: c.req.param("id"), ...c.req.valid("json") }),
    ),
  )
  .post("/:id/disconnect", async (c) => {
    await disconnect(c.var.hub, c.var.principal, c.req.param("id"));
    return c.json(done);
  })
  .put("/:id/mappings", body(mapLictoryProject), async (c) => {
    const { projectId, mapped } = c.req.valid("json");
    await mapProject(c.var.hub, c.var.principal, c.req.param("id"), projectId, mapped);
    return c.json(done);
  });

// Git authenticates with a ticket minted under the node lease, never cookies.
export const lictoryGit = router().on(["GET", "POST", "PUT"], "/lictory/git/:org/:attempt/*", (c) =>
  serveRepository(c.var.hub, c.req.param("org"), c.req.param("attempt"), c.req.raw),
);
