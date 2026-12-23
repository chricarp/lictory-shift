import { projectInput, projectRole } from "@lictory/shift-contracts";
import { z } from "zod";
import {
  addProject,
  listCandidates,
  listProjects,
  readProject,
  retryRepository,
  setProjectArchived,
  setProjectMember,
  setProjectPaused,
  updateProject,
} from "../domain/projects.ts";
import { deleteProject } from "../domain/retention.ts";
import { repairLast } from "../domain/repairs.ts";
import { body, done, query, router } from "./kit.ts";

export const projects = router()
  .get("/projects", query(z.object({ archived: z.stringbool().optional() })), async (c) =>
    c.json({
      projects: await listProjects(c.var.hub, c.var.principal, c.req.valid("query").archived),
    }),
  )
  .post("/projects", body(projectInput), async (c) => {
    const { id } = await addProject(c.var.hub, c.var.principal, c.req.valid("json"));
    return c.json(await readProject(c.var.hub, c.var.principal, id), 201);
  })
  .get("/projects/:id", async (c) =>
    c.json(await readProject(c.var.hub, c.var.principal, c.req.param("id"))),
  )
  .put("/projects/:id", body(projectInput), async (c) => {
    await updateProject(c.var.hub, c.var.principal, c.req.param("id"), c.req.valid("json"));
    return c.json(await readProject(c.var.hub, c.var.principal, c.req.param("id")));
  })
  .delete("/projects/:id", async (c) => {
    await deleteProject(c.var.hub, c.var.principal, c.req.param("id"));
    return c.json(done);
  })
  .post(
    "/projects/:id/steps",
    body(z.object({ step: z.enum(["pause", "resume", "archive", "restore", "retry"]) })),
    async (c) => {
      const { step } = c.req.valid("json");
      if (step === "retry") {
        await retryRepository(c.var.hub, c.var.principal, c.req.param("id"));
        return c.json(done);
      }
      const change = step === "pause" || step === "resume" ? setProjectPaused : setProjectArchived;
      await change(
        c.var.hub,
        c.var.principal,
        c.req.param("id"),
        step === "pause" || step === "archive",
      );
      return c.json(done);
    },
  )
  .post("/projects/:id/repair", async (c) =>
    c.json({ job: await repairLast(c.var.hub, c.var.principal, c.req.param("id")) }, 201),
  )
  .get("/projects/:id/candidates", async (c) =>
    c.json({ people: await listCandidates(c.var.hub, c.var.principal, c.req.param("id")) }),
  )
  .put(
    "/projects/:id/members/:userId",
    body(z.object({ role: projectRole.nullable() })),
    async (c) => {
      await setProjectMember(
        c.var.hub,
        c.var.principal,
        c.req.param("id"),
        c.req.param("userId"),
        c.req.valid("json").role,
      );
      return c.json(done);
    },
  );
