import {
  checkLictory,
  connectLictory,
  enrollment,
  lictoryProject,
  lictoryRepositories,
} from "@lictory/shift-contracts/lictory";
import {
  allowRepositories,
  check,
  connect,
  disconnect,
  handOver,
  listConnections,
  reconnect,
} from "../lictory/connections.ts";
import { serveRepository } from "../lictory/git.ts";
import { serveTools } from "../lictory/mcp.ts";
import { body, done, router } from "./kit.ts";

export const lictory = router()
  .basePath("/lictory/connections")
  .get("/", async (c) => c.json({ connections: await listConnections(c.var.hub, c.var.principal) }))
  .post("/check", body(checkLictory), async (c) =>
    c.json(await check(c.var.hub, c.var.principal, c.req.valid("json"))),
  )
  .post("/", body(connectLictory), async (c) =>
    c.json(await connect(c.var.hub, c.var.principal, c.req.valid("json")), 201),
  )
  .post("/:id/reconnect", body(enrollment), async (c) =>
    c.json(
      await reconnect(c.var.hub, c.var.principal, c.req.param("id"), c.req.valid("json").token),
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
  .post("/:id/projects", body(lictoryProject), async (c) => {
    await handOver(c.var.hub, c.var.principal, c.req.param("id"), c.req.valid("json"));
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
