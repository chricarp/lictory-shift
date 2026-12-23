import { scheduleInput } from "@lictory/shift-contracts";
import { hostInput, manifestInput, changeInput } from "@lictory/shift-contracts/hosts";
import { z } from "zod";
import { notFound, type Hub } from "../domain/core.ts";
import type { Principal } from "../domain/access.ts";
import { decideChange } from "../domain/changes.ts";
import {
  checkHost,
  connectHost,
  finishManifest,
  resumeManifest,
  manifestOrganization,
  listConnections,
  readConnection,
  listRepositories,
  removeConnection,
  saveConnection,
  startManifest,
} from "../domain/connections.ts";
import { listProjects } from "../domain/projects.ts";
import {
  deleteSchedule,
  listSchedules,
  readSchedule,
  nextRuns,
  runNow,
  saveSchedule,
} from "../domain/schedules.ts";
import { body, done, query, router } from "./kit.ts";

/** Whoever comes back from the code host's page must belong where the setup began. */
function returning(hub: Hub, p: Principal, state: string) {
  if (p.kind !== "person" || p.token || manifestOrganization(hub, state) !== p.organizationId)
    throw notFound("setup");
  return p;
}
const state = z.string().min(20).max(200);
export const connections = router()
  .get("/connections", async (c) =>
    c.json({ connections: await listConnections(c.var.hub, c.var.principal) }),
  )
  .post("/connections", body(hostInput), async (c) => {
    const { hub, principal } = c.var;
    return c.json(await connectHost(hub, principal, c.req.valid("json")), 201);
  })
  .get("/connections/:id", async (c) =>
    c.json(await readConnection(c.var.hub, c.var.principal, c.req.param("id"))),
  )
  .put("/connections/:id", body(hostInput), async (c) => {
    const { hub, principal } = c.var;
    const { id } = await saveConnection(hub, principal, c.req.valid("json"), c.req.param("id"));
    return c.json(await checkHost(hub, principal, id));
  })
  .delete("/connections/:id", async (c) => {
    await removeConnection(c.var.hub, c.var.principal, c.req.param("id"));
    return c.json(done);
  })
  .post("/connections/:id/test", async (c) =>
    c.json(await checkHost(c.var.hub, c.var.principal, c.req.param("id"))),
  )
  .post("/connections/:id/install", async (c) =>
    c.json(await resumeManifest(c.var.hub, c.var.principal, c.req.param("id"))),
  )
  .get("/connections/:id/repositories", async (c) =>
    c.json({ repositories: await listRepositories(c.var.hub, c.var.principal, c.req.param("id")) }),
  )
  .post("/connections/github/manifest", body(manifestInput), async (c) =>
    c.json(await startManifest(c.var.hub, c.var.principal, c.req.valid("json"))),
  )
  .get(
    "/connections/github/callback",
    query(z.object({ state, code: z.string().regex(/^[\w-]{1,300}$/) })),
    async (c) => {
      const { state, code } = c.req.valid("query");
      return c.redirect(
        await finishManifest(c.var.hub, returning(c.var.hub, c.var.principal, state), state, {
          code,
        }),
      );
    },
  )
  .get(
    "/connections/github/installed",
    query(z.object({ state, installation_id: z.string().regex(/^[1-9]\d*$/) })),
    async (c) => {
      const { state, installation_id } = c.req.valid("query");
      const person = returning(c.var.hub, c.var.principal, state);
      await finishManifest(c.var.hub, person, state, { installationId: installation_id });
      await checkHost(c.var.hub, person, state.split(".")[0]!);
      // Whoever has no project yet goes on with the first steps.
      const projects = await listProjects(c.var.hub, person);
      return c.redirect(projects.length ? "/settings/code-hosts" : "/");
    },
  )
  .post("/jobs/:id/approve", body(changeInput), async (c) => {
    await decideChange(
      c.var.hub,
      c.var.principal,
      c.req.param("id"),
      c.req.valid("json").headSha,
      "approve",
    );
    return c.json(done);
  })
  .post("/jobs/:id/withdraw-approval", body(changeInput), async (c) => {
    await decideChange(
      c.var.hub,
      c.var.principal,
      c.req.param("id"),
      c.req.valid("json").headSha,
      "withdraw-approval",
    );
    return c.json(done);
  })
  .post("/jobs/:id/rerun-review", body(changeInput), async (c) => {
    await decideChange(
      c.var.hub,
      c.var.principal,
      c.req.param("id"),
      c.req.valid("json").headSha,
      "rerun-review",
    );
    return c.json(done);
  })
  .post(
    "/jobs/:id/override-review",
    body(changeInput.extend({ reason: z.string().trim().min(1).max(2000) })),
    async (c) => {
      const { headSha, reason } = c.req.valid("json");
      await decideChange(
        c.var.hub,
        c.var.principal,
        c.req.param("id"),
        headSha,
        "override-review",
        reason,
      );
      return c.json(done);
    },
  )
  .post("/jobs/:id/merge", body(changeInput), async (c) => {
    await decideChange(
      c.var.hub,
      c.var.principal,
      c.req.param("id"),
      c.req.valid("json").headSha,
      "merge",
    );
    return c.json(done, 202);
  })
  .get("/schedules", query(z.object({ projectId: z.string().optional() })), async (c) =>
    c.json({
      schedules: await listSchedules(c.var.hub, c.var.principal, c.req.valid("query").projectId),
    }),
  )
  .post("/schedules", body(scheduleInput), async (c) => {
    const { created, ...saved } = await saveSchedule(
      c.var.hub,
      c.var.principal,
      c.req.valid("json"),
      undefined,
      c.req.header("idempotency-key"),
    );
    return c.json(saved, created ? 201 : 200);
  })
  .post("/schedules/preview", body(scheduleInput.pick({ cron: true, timeZone: true })), (c) =>
    c.json({ runs: nextRuns(c.req.valid("json")) }),
  )
  .get("/schedules/:id", async (c) =>
    c.json(await readSchedule(c.var.hub, c.var.principal, c.req.param("id"))),
  )
  .put("/schedules/:id", body(scheduleInput), async (c) => {
    const { created: _, ...saved } = await saveSchedule(
      c.var.hub,
      c.var.principal,
      c.req.valid("json"),
      c.req.param("id"),
    );
    return c.json(saved);
  })
  .delete("/schedules/:id", async (c) => {
    await deleteSchedule(c.var.hub, c.var.principal, c.req.param("id"));
    return c.json(done);
  })
  .post("/schedules/:id/run", async (c) =>
    c.json({ jobId: await runNow(c.var.hub, c.var.principal, c.req.param("id")) }, 201),
  );
