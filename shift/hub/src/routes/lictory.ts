import {
  connectLictory,
  enrollment,
  lictoryProject,
  lictoryRepositories,
} from "@lictory/shift-contracts/lictory";
import {
  allowRepositories,
  disconnect,
  enroll,
  listConnections,
  setManaged,
} from "../lictory/connections.ts";
import { serveRepository } from "../lictory/git.ts";
import { serveTools } from "../lictory/mcp.ts";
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
  .put("/:id/repositories", body(lictoryRepositories), async (c) => {
    await allowRepositories(c.var.hub, c.var.principal, c.req.param("id"), c.req.valid("json"));
    return c.json(done);
  })
  .put("/:id/projects", body(lictoryProject), async (c) => {
    await setManaged(c.var.hub, c.var.principal, c.req.param("id"), c.req.valid("json"));
    return c.json(done);
  });

// Both authenticate with what one attempt got under its node's lease, never cookies.
export const lictoryAgent = router()
  .on(["GET", "POST", "PUT"], "/lictory/git/:org/:attempt/*", (c) =>
    serveRepository(c.var.hub, c.req.param("org"), c.req.param("attempt"), c.req.raw),
  )
  .on(["GET", "POST", "DELETE"], "/lictory/mcp/:org/:attempt", (c) =>
    serveTools(c.var.hub, c.req.param("org"), c.req.param("attempt"), c.req.raw),
  );
