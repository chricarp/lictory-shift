import {
  projectEnvironment,
  projectSecretInput,
  projectSecretName,
} from "@lictory/shift-contracts/environment";
import {
  deleteProjectSecret,
  putProjectSecret,
  readEnvironment,
  saveEnvironment,
} from "../domain/environment.ts";
import { body, done, router } from "./kit.ts";

export const environment = router()
  .get("/projects/:id/environment", async (c) =>
    c.json(await readEnvironment(c.var.hub, c.var.principal, c.req.param("id"))),
  )
  .put("/projects/:id/environment", body(projectEnvironment), async (c) => {
    await saveEnvironment(c.var.hub, c.var.principal, c.req.param("id"), c.req.valid("json"));
    return c.json(await readEnvironment(c.var.hub, c.var.principal, c.req.param("id")));
  })
  .put("/projects/:id/secrets/:name", body(projectSecretInput), async (c) => {
    const name = projectSecretName.parse(c.req.param("name"));
    await putProjectSecret(
      c.var.hub,
      c.var.principal,
      c.req.param("id"),
      name,
      c.req.valid("json"),
    );
    return c.json(done);
  })
  .delete("/projects/:id/secrets/:name", async (c) => {
    const { id, name } = c.req.param();
    await deleteProjectSecret(c.var.hub, c.var.principal, id, name);
    return c.json(done);
  });
