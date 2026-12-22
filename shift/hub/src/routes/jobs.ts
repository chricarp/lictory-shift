import { changeStates, jobStates } from "@lictory/shift-contracts";
import { answerInput, messageInput, retryInput, startJobInput } from "@lictory/shift-contracts/api";
import { batchInput } from "@lictory/shift-contracts/automation";
import { startBatch, collectBatch } from "../domain/batches.ts";
import { MAX_FILE } from "@lictory/shift-contracts/files";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { ShiftError } from "../domain/core.ts";
import { addFile, readFile } from "../domain/files.ts";
import {
  answerRequest,
  cancelJob,
  finishJob,
  followUpJob,
  holdJob,
  interruptJob,
  keepJobOpen,
  messageJob,
  resumeJob,
  retryJob,
  startJob,
} from "../domain/jobs.ts";
import { attention, summary, dismissFailure } from "../domain/attention.ts";
import { keepJob } from "../domain/groups.ts";
import { listJobs, listRequests, readJob, readJobEvents } from "../domain/views.ts";
import { publishJob, readDiff, readPatch } from "../domain/work.ts";
import { body, done, query, router } from "./kit.ts";

const listQuery = z.object({
  projectId: z.string().optional(),
  /** Comma-separated job states. */
  states: z
    .string()
    .transform((v) => v.split(","))
    .pipe(z.array(z.enum(jobStates)))
    .optional(),
  /** Comma-separated states of the pull request. */
  changes: z
    .string()
    .transform((v) => v.split(","))
    .pipe(z.array(z.enum(changeStates)))
    .optional(),
  before: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  search: z.string().max(200).optional(),
  mine: z.stringbool().optional(),
});
const eventsQuery = z.object({
  after: z.coerce.number().int().min(0).optional(),
  before: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});
const fileQuery = z.object({ name: z.string().min(1).max(300) });
/** What a browser may show. Anything else is only downloaded: it could be a page. */
const images: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};
const upTo = (maxSize: number) =>
  bodyLimit({
    maxSize,
    onError: () => {
      throw new ShiftError("invalid", `Send files up to ${maxSize / 2 ** 20} MB each.`);
    },
  });
const steps = {
  hold: holdJob,
  resume: resumeJob,
  cancel: cancelJob,
  retry: (...[hub, principal, id]: Parameters<typeof cancelJob>) => retryJob(hub, principal, id),
  interrupt: interruptJob,
  finish: finishJob,
  publish: publishJob,
};

const scope = listQuery.pick({ projectId: true, mine: true });
export const jobs = router()
  .post("/batches", body(batchInput), async (c) =>
    c.json(await startBatch(c.var.hub, c.var.principal, c.req.valid("json")), 201),
  )
  .get("/batches/:id", async (c) =>
    c.json(await collectBatch(c.var.hub, c.var.principal, c.req.param("id"))),
  )
  .get(
    "/attention",
    query(scope.extend({ cursor: z.string().optional(), limit: listQuery.shape.limit })),
    async (c) => c.json(await attention(c.var.hub, c.var.principal, c.req.valid("query"))),
  )
  .post(
    "/attention/:id",
    body(z.object({ generation: z.number().int().nonnegative(), dismiss: z.boolean() })),
    async (c) => {
      const { generation, dismiss } = c.req.valid("json");
      await dismissFailure(c.var.hub, c.var.principal, c.req.param("id"), generation, dismiss);
      return c.json(done);
    },
  )
  .get("/summary", query(scope.extend({ since: z.iso.datetime({ offset: true }) })), async (c) =>
    c.json(await summary(c.var.hub, c.var.principal, c.req.valid("query"))),
  )
  .get("/jobs", query(listQuery), async (c) =>
    c.json(await listJobs(c.var.hub, c.var.principal, c.req.valid("query"))),
  )
  .post("/jobs", body(startJobInput), async (c) => {
    const { job, created } = await startJob(
      c.var.hub,
      c.var.principal,
      c.req.valid("json"),
      c.req.header("idempotency-key"),
    );
    return c.json(await readJob(c.var.hub, c.var.principal, job.id), created ? 201 : 200);
  })
  .get("/jobs/:id", async (c) =>
    c.json(await readJob(c.var.hub, c.var.principal, c.req.param("id"))),
  )
  .get("/jobs/:id/events", query(eventsQuery), async (c) =>
    c.json({
      events: await readJobEvents(
        c.var.hub,
        c.var.principal,
        c.req.param("id"),
        c.req.valid("query"),
      ),
    }),
  )
  .get("/jobs/:id/diff", async (c) =>
    c.json(await readDiff(c.var.hub, c.var.principal, c.req.param("id"))),
  )
  .get("/jobs/:id/patch", async (c) => {
    const { name, patch } = await readPatch(c.var.hub, c.var.principal, c.req.param("id"));
    return c.body(new Uint8Array(patch), 200, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${name}"`,
    });
  })
  // The file itself is the body.
  .post("/jobs/:id/files", query(fileQuery), upTo(MAX_FILE), async (c) =>
    c.json(
      await addFile(
        c.var.hub,
        c.var.principal,
        c.req.param("id"),
        c.req.valid("query").name,
        Buffer.from(await c.req.arrayBuffer()),
      ),
      201,
    ),
  )
  .get("/jobs/:id/files/:file", async (c) => {
    const { hub, principal } = c.var;
    const { name, content } = await readFile(
      hub,
      principal,
      c.req.param("id"),
      c.req.param("file"),
    );
    const image = images[name.slice(name.lastIndexOf(".") + 1).toLowerCase()];
    return c.body(new Uint8Array(content), 200, {
      "Content-Type": image ?? "application/octet-stream",
      "Content-Disposition": `${image ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`,
    });
  })
  .post("/jobs/:id/messages", body(messageInput), async (c) => {
    await messageJob(
      c.var.hub,
      c.var.principal,
      c.req.param("id"),
      c.req.valid("json").text,
      c.req.header("idempotency-key"),
    );
    return c.json(done);
  })
  .post("/jobs/:id/follow-ups", body(messageInput), async (c) => {
    await followUpJob(
      c.var.hub,
      c.var.principal,
      c.req.param("id"),
      c.req.valid("json").text,
      c.req.header("idempotency-key"),
    );
    return c.json(done);
  })
  .post(
    "/jobs/:id/steps",
    body(z.object({ step: z.enum(Object.keys(steps) as [keyof typeof steps]) })),
    async (c) => {
      await steps[c.req.valid("json").step](c.var.hub, c.var.principal, c.req.param("id"));
      return c.json(done);
    },
  )
  .post("/jobs/:id/retry", body(retryInput), async (c) => {
    await retryJob(c.var.hub, c.var.principal, c.req.param("id"), c.req.valid("json"));
    return c.json(done);
  })
  .post("/jobs/:id/keep", async (c) => {
    await keepJob(c.var.hub, c.var.principal, c.req.param("id"));
    return c.json(done);
  })
  .put("/jobs/:id/keep-open", body(z.object({ open: z.boolean() })), async (c) => {
    await keepJobOpen(c.var.hub, c.var.principal, c.req.param("id"), c.req.valid("json").open);
    return c.json(done);
  })
  .get(
    "/requests",
    query(z.object({ jobId: z.string().optional(), open: z.stringbool().optional() })),
    async (c) =>
      c.json({ requests: await listRequests(c.var.hub, c.var.principal, c.req.valid("query")) }),
  )
  .post("/requests/:id/answer", body(answerInput), async (c) => {
    await answerRequest(c.var.hub, c.var.principal, c.req.param("id"), c.req.valid("json"));
    return c.json(done);
  });
