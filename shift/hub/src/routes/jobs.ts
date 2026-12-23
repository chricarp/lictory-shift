import { changeStates, jobStates } from "@lictory/shift-contracts";
import {
  jobStep,
  answerInput,
  messageInput,
  titleInput,
  retryInput,
  startJobInput,
} from "@lictory/shift-contracts/api";
import { MAX_FILE, MAX_START_FILES } from "@lictory/shift-contracts/files";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { ShiftError } from "../domain/core.ts";
import { addFile, readFile } from "../domain/files.ts";
import {
  answerRequest,
  cancelJob,
  finishJob,
  holdJob,
  interruptJob,
  keepJobOpen,
  runNext,
  messageJob,
  resumeJob,
  renameJob,
  retryJob,
} from "../domain/jobs.ts";
import { start } from "../domain/adopt.ts";
import { attention, summary, dismissJob } from "../domain/attention.ts";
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
  /** Jobs that changed state or merged since. */
  since: z.iso.datetime({ offset: true }).optional(),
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
const upTo = (maxSize: number, message: string) =>
  bodyLimit({
    maxSize,
    onError: () => {
      throw new ShiftError("invalid", message);
    },
  });
const mb = (bytes: number) => `${bytes / 2 ** 20} MB`;
/** Files arrive in base64, which makes three bytes four. */
const startSize = upTo(
  MAX_START_FILES * 1.4,
  `Send files of up to ${mb(MAX_START_FILES)} together with a new job. Send larger ones in a message.`,
);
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
      await dismissJob(c.var.hub, c.var.principal, c.req.param("id"), generation, dismiss);
      return c.json(done);
    },
  )
  .get("/summary", query(scope.extend({ since: listQuery.shape.since.unwrap() })), async (c) =>
    c.json(await summary(c.var.hub, c.var.principal, c.req.valid("query"))),
  )
  .get("/jobs", query(listQuery), async (c) =>
    c.json(await listJobs(c.var.hub, c.var.principal, c.req.valid("query"))),
  )
  .post("/jobs", startSize, body(startJobInput), async (c) => {
    const { job, created } = await start(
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
  .post(
    "/jobs/:id/files",
    query(fileQuery),
    upTo(MAX_FILE, `Send files up to ${mb(MAX_FILE)} each.`),
    async (c) =>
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
    const waitsForAnswer = await messageJob(
      c.var.hub,
      c.var.principal,
      c.req.param("id"),
      c.req.valid("json").text,
      c.req.header("idempotency-key"),
    );
    return c.json({ ...done, waitsForAnswer });
  })
  .post("/jobs/:id/steps", body(z.object({ step: jobStep })), async (c) => {
    await steps[c.req.valid("json").step](c.var.hub, c.var.principal, c.req.param("id"));
    return c.json(done);
  })
  .post("/jobs/:id/retry", body(retryInput), async (c) => {
    await retryJob(
      c.var.hub,
      c.var.principal,
      c.req.param("id"),
      c.req.valid("json"),
      c.req.header("idempotency-key"),
    );
    return c.json(done);
  })
  .put("/jobs/:id/title", body(titleInput), async (c) => {
    await renameJob(c.var.hub, c.var.principal, c.req.param("id"), c.req.valid("json").title);
    return c.json(done);
  })
  .put("/jobs/:id/run-next", body(z.object({ next: z.boolean() })), async (c) => {
    await runNext(c.var.hub, c.var.principal, c.req.param("id"), c.req.valid("json").next);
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
