import {
  claimRequest,
  diffRequest,
  endedRequest,
  enrollRequest,
  eventsRequest,
  fileReadRequest,
  finishRequest,
  gitCredentialRequest,
  heartbeatRequest,
  inputsRequest,
  MAX_SESSION,
  MAX_WORK,
  NODE_API,
  releaseRequest,
  fileKeepRequest,
  secretsRequest,
  sessionRequest,
  startRequest,
  workReadRequest,
  workRequest,
} from "@lictory/shift-contracts/node-protocol";
import { MAX_FILE } from "@lictory/shift-contracts/files";
import { and, eq } from "drizzle-orm";
import { bodyLimit } from "hono/body-limit";
import { project } from "../db/schema.ts";
import { fileFor, fileFrom } from "../domain/files.ts";
import { secretsAgain } from "../domain/environment.ts";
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
import { plansFor } from "../domain/machine-sign-ins.ts";
import { keepSession, readSession } from "../domain/sessions.ts";
import { endedJobs, keepWork, readWork, saveDiff } from "../domain/work.ts";
import { ticket } from "../lictory/git.ts";
import { leaseCredential } from "../hosts/git.ts";
import { body, done, router } from "./kit.ts";

const readLine = (line: Buffer): unknown => {
  try {
    return JSON.parse(line.toString());
  } catch {
    return null;
  }
};
const upTo = (maxSize: number) =>
  bodyLimit({
    maxSize,
    onError: () => {
      throw new ProtocolError("invalid", "This is more than the hub takes.");
    },
  });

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
  .post("/plans", async (c) => c.json({ plans: await plansFor(c.var.hub, c.var.node) }))
  .post("/claim", body(claimRequest), async (c) => {
    const { wait, freeSlots, shared } = c.req.valid("json");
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
      const assignment = await claim(hub, node, shared).finally(() => null);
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
        review: row.sourceKind === "review" || row.readOnly,
        git:
          row.authority === "lictory"
            ? ticket(hub, w.organizationId, c.req.param("id"), purpose)
            : null,
      }),
    );
    if (review && purpose === "publish")
      throw new ProtocolError("invalid", "This job only reads. It cannot publish.");
    return c.json(git ?? leaseCredential(hub, target, c.req.param("id"), purpose));
  })
  .post("/attempts/:id/secrets", body(secretsRequest), async (c) => {
    const { hub, node } = c.var;
    const lease = { attemptId: c.req.param("id"), leaseToken: c.req.valid("json").leaseToken };
    return c.json({ secrets: await secretsAgain(hub, node, lease) });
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
  .post("/attempts/:id/diff", upTo(MAX_WORK), body(diffRequest), async (c) => {
    await saveDiff(c.var.hub, c.var.node, c.req.param("id"), c.req.valid("json"));
    return c.json(done);
  })
  // One line of JSON, then the bundle.
  .post("/attempts/:id/work", upTo(MAX_WORK + 4096), async (c) => {
    const whole = Buffer.from(await c.req.arrayBuffer());
    const line = whole.subarray(0, 4096).indexOf("\n");
    const about = workRequest.safeParse(readLine(whole.subarray(0, Math.max(0, line))));
    if (!about.success) throw new ProtocolError("invalid", "Say first whose work this is.");
    await keepWork(c.var.hub, c.var.node, c.req.param("id"), about.data, whole.subarray(line + 1));
    return c.json(done);
  })
  .post("/attempts/:id/work/read", body(workReadRequest), async (c) => {
    const lease = { attemptId: c.req.param("id"), leaseToken: c.req.valid("json").leaseToken };
    return c.body(new Uint8Array(await readWork(c.var.hub, c.var.node, lease)), 200, {
      "Content-Type": "application/octet-stream",
    });
  })
  .post("/attempts/:id/ended", body(endedRequest), async (c) => {
    const { leaseToken, jobs } = c.req.valid("json");
    const lease = { attemptId: c.req.param("id"), leaseToken };
    return c.json({ ended: await endedJobs(c.var.hub, c.var.node, lease, jobs) });
  })
  .post("/attempts/:id/files/read", body(fileReadRequest), async (c) => {
    const { leaseToken, id } = c.req.valid("json");
    const lease = { attemptId: c.req.param("id"), leaseToken };
    return c.body(new Uint8Array(await fileFor(c.var.hub, c.var.node, lease, id)), 200, {
      "Content-Type": "application/octet-stream",
    });
  })
  .post("/attempts/:id/files", upTo(MAX_FILE + 4096), async (c) => {
    const whole = Buffer.from(await c.req.arrayBuffer());
    const line = whole.subarray(0, 4096).indexOf("\n");
    const about = fileKeepRequest.safeParse(readLine(whole.subarray(0, Math.max(0, line))));
    if (!about.success) throw new ProtocolError("invalid", "Say first whose file this is.");
    const { leaseToken, name } = about.data;
    const lease = { attemptId: c.req.param("id"), leaseToken };
    await fileFrom(c.var.hub, c.var.node, lease, name, whole.subarray(line + 1));
    return c.json(done);
  })
  .post("/attempts/:id/session", upTo(MAX_SESSION + 4096), async (c) => {
    const whole = Buffer.from(await c.req.arrayBuffer());
    const line = whole.subarray(0, 4096).indexOf("\n");
    const about = sessionRequest.safeParse(readLine(whole.subarray(0, Math.max(0, line))));
    if (!about.success) throw new ProtocolError("invalid", "Say first whose session this is.");
    const { hub, node } = c.var;
    await keepSession(hub, node, c.req.param("id"), about.data, whole.subarray(line + 1));
    return c.json(done);
  })
  .post("/attempts/:id/session/read", body(workReadRequest), async (c) => {
    const lease = { attemptId: c.req.param("id"), leaseToken: c.req.valid("json").leaseToken };
    return c.body(new Uint8Array(await readSession(c.var.hub, c.var.node, lease)), 200, {
      "Content-Type": "application/octet-stream",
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
