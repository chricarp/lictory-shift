import {
  claimRequest,
  enrollRequest,
  eventsRequest,
  finishRequest,
  gitCredentialRequest,
  heartbeatRequest,
  inputsRequest,
  NODE_API,
  releaseRequest,
  startRequest,
} from "@lictory/shift-contracts/node-protocol";
import { and, eq } from "drizzle-orm";
import { project } from "../db/schema.ts";
import { enroll, nodeByCredential } from "../domain/fleet.ts";
import {
  appendEvents,
  claim,
  finished,
  heartbeat,
  ProtocolError,
  readInputs,
  released,
  started,
  withLease,
} from "../domain/leases.ts";
import { ticket } from "../lictory/git.ts";
import { leaseCredential } from "../hosts/git.ts";
import { body, done, router } from "./kit.ts";

/** What nodes call. Outbound from the node only. */
export const nodeRoutes = router()
  .basePath(NODE_API)
  .post("/enroll", body(enrollRequest), async (c) =>
    c.json(await enroll(c.var.hub, c.req.valid("json")), 201),
  )
  .use(async (c, next) => {
    const credential = c.req.header("authorization")?.match(/^Bearer (shiftnode_\S+)$/)?.[1];
    if (!credential) throw new ProtocolError("unauthorized", "Send the node's credential.");
    c.set("node", await nodeByCredential(c.var.hub, credential));
    await next();
  })
  .post("/heartbeat", body(heartbeatRequest), async (c) =>
    c.json(await heartbeat(c.var.hub, c.var.node, c.req.valid("json"))),
  )
  .post("/claim", body(claimRequest), async (c) => {
    const { wait, freeSlots } = c.req.valid("json");
    const { hub, node } = c.var;
    if (!freeSlots) return c.json({ assignment: null });
    const until = Date.now() + wait * 1000;
    for (;;) {
      // Listening starts before the look, so work that arrives in between is not missed.
      const ready = new AbortController();
      const signal = AbortSignal.any([ready.signal, c.req.raw.signal]);
      const woken = hub.bus.wait(
        (n) =>
          n.organizationId === node.organizationId &&
          (n.topic === "work" || (n.topic === "node" && n.id === node.id)),
        Math.max(0, until - Date.now()),
        signal,
      );
      const assignment = await claim(hub, node).finally(() => null);
      if (assignment || Date.now() >= until) {
        ready.abort();
        return c.json({ assignment });
      }
      if (!(await woken) && Date.now() < until) return c.json({ assignment: null });
    }
  })
  .post("/attempts/:id/start", body(startRequest), async (c) => {
    await started(c.var.hub, c.var.node, c.req.param("id"), c.req.valid("json"));
    return c.json(done);
  })
  .post("/attempts/:id/git-credential", body(gitCredentialRequest), async (c) => {
    const { hub, node } = c.var;
    const { leaseToken, purpose } = c.req.valid("json");
    // The lease is checked first; the code host is asked outside the transaction.
    const { target, git, review } = await withLease(
      hub,
      node,
      { attemptId: c.req.param("id"), leaseToken },
      async (w, row) => ({
        target: (
          await w.tx
            .select()
            .from(project)
            .where(and(eq(project.id, row.projectId), eq(project.organizationId, w.organizationId)))
        )[0]!,
        review: row.sourceKind === "review",
        git:
          row.authority === "lictory"
            ? ticket(hub, w.organizationId, c.req.param("id"), purpose)
            : null,
      }),
    );
    if (review && purpose === "publish")
      throw new ProtocolError("invalid", "Review jobs cannot publish.");
    return c.json(git ?? leaseCredential(hub, target, c.req.param("id"), purpose));
  })
  .post("/attempts/:id/events", body(eventsRequest), async (c) =>
    c.json(await appendEvents(c.var.hub, c.var.node, c.req.param("id"), c.req.valid("json"))),
  )
  .post("/attempts/:id/inputs", body(inputsRequest), async (c) => {
    const { leaseToken, after, wait } = c.req.valid("json");
    const { hub, node } = c.var;
    const id = c.req.param("id");
    const first = await readInputs(hub, node, id, leaseToken, after);
    if (first.inputs.length || !wait) return c.json({ inputs: first.inputs });
    const ready = new AbortController();
    const woken = hub.bus.wait(
      (n) => n.topic === "input" && n.id === first.jobId,
      wait * 1000,
      AbortSignal.any([ready.signal, c.req.raw.signal]),
    );
    // Asked again now that we listen, for what arrived in between.
    const second = await readInputs(hub, node, id, leaseToken, after).finally(() => null);
    if (second.inputs.length) {
      ready.abort();
      return c.json({ inputs: second.inputs });
    }
    return c.json({
      inputs: (await woken) ? (await readInputs(hub, node, id, leaseToken, after)).inputs : [],
    });
  })
  .post("/attempts/:id/finish", body(finishRequest), async (c) => {
    await finished(c.var.hub, c.var.node, c.req.param("id"), c.req.valid("json"));
    return c.json(done);
  })
  .post("/attempts/:id/release", body(releaseRequest), async (c) => {
    await released(c.var.hub, c.var.node, c.req.param("id"), c.req.valid("json"));
    return c.json(done);
  });
