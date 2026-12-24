import { z } from "zod";
import {
  admitNode,
  createEnrollment,
  createPool,
  deletePool,
  emergencyStop,
  readStop,
  resumeEverything,
  moveNode,
  readFleet,
  setNode,
  updatePool,
} from "../domain/fleet.ts";
import { agentStep, codingTool } from "@lictory/shift-contracts";
import { changeAgent, checkNow } from "../domain/agent-versions.ts";
import { notFound } from "../domain/core.ts";
import { body, done, router } from "./kit.ts";

const poolInput = z.object({
  name: z.string().trim().min(1).max(80),
  projectIds: z.array(z.string()).max(500).nullable().default(null),
});

export const fleet = router()
  .get("/machines", async (c) => c.json(await readFleet(c.var.hub, c.var.principal)))
  .post("/machines/agents/check", async (c) => {
    await checkNow(c.var.hub, c.var.principal);
    return c.json(done);
  })
  .post("/machines/agents/:tool", body(agentStep), async (c) => {
    const tool = codingTool.safeParse(c.req.param("tool"));
    if (!tool.success) throw notFound("coding agent");
    await changeAgent(c.var.hub, c.var.principal, tool.data, c.req.valid("json"));
    return c.json(done);
  })
  .post("/pools", body(poolInput), async (c) =>
    c.json({ id: (await createPool(c.var.hub, c.var.principal, c.req.valid("json"))).id }, 201),
  )
  .put("/pools/:id", body(poolInput), async (c) => {
    await updatePool(c.var.hub, c.var.principal, c.req.param("id"), c.req.valid("json"));
    return c.json(done);
  })
  .delete("/pools/:id", async (c) => {
    await deletePool(c.var.hub, c.var.principal, c.req.param("id"));
    return c.json(done);
  })
  .post("/pools/:id/enrollments", async (c) => {
    const { token, expiresAt } = await createEnrollment(
      c.var.hub,
      c.var.principal,
      c.req.param("id"),
    );
    return c.json(
      { token, expiresAt: expiresAt.toISOString(), url: c.var.hub.config.SHIFT_URL },
      201,
    );
  })
  .put(
    "/machines/:id",
    body(z.object({ name: z.string().trim().min(1).max(80), poolId: z.string() })),
    async (c) => {
      await moveNode(c.var.hub, c.var.principal, c.req.param("id"), c.req.valid("json"));
      return c.json(done);
    },
  )
  .post(
    "/machines/:id/steps",
    body(z.object({ step: z.enum(["drain", "resume", "quarantine", "remove"]) })),
    async (c) => {
      await setNode(c.var.hub, c.var.principal, c.req.param("id"), c.req.valid("json").step);
      return c.json(done);
    },
  )
  .post("/machines/:id/admit", async (c) => {
    await admitNode(c.var.hub, c.var.principal, c.req.param("id"));
    return c.json(done);
  })
  .get("/stop", async (c) => c.json({ stopped: await readStop(c.var.hub, c.var.principal) }))
  .post("/stop", async (c) => c.json(await emergencyStop(c.var.hub, c.var.principal)))
  .delete("/stop", async (c) => c.json(await resumeEverything(c.var.hub, c.var.principal)));
