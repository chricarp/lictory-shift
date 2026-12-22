import { startJobInput } from "@lictory/shift-contracts/api";
import { z } from "zod";
import { auditOnce } from "../auth/audit.ts";
import { principalOf } from "../auth/principal.ts";
import type { Principal } from "../domain/access.ts";
import { ShiftError, type Hub } from "../domain/core.ts";
import { cancelJob, followUpJob, messageJob, startJob } from "../domain/jobs.ts";
import { listProjects } from "../domain/projects.ts";
import { listJobs, readJob, readJobEvents, runningStates } from "../domain/views.ts";
import { router } from "./kit.ts";

// Lets any agent hand work to the factory: the Model Context Protocol over plain HTTP requests,
// without sessions. It offers what the token's scopes allow, through the same functions as the API.

const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];
type Tool = {
  description: string;
  input: z.ZodObject;
  readOnly: boolean;
  run(hub: Hub, by: Principal, input: never): Promise<unknown>;
};
const tool = <S extends z.ZodObject>(
  description: string,
  input: S,
  readOnly: boolean,
  run: (hub: Hub, by: Principal, input: z.output<S>) => Promise<unknown>,
): Tool => ({ description, input, readOnly, run });
const jobId = z.object({ jobId: z.string() });

const tools: Record<string, Tool> = {
  list_projects: tool("The projects you can start jobs in.", z.object({}), true, async (hub, by) =>
    (await listProjects(hub, by)).map(({ id, name, key, repository, capabilities }) => ({
      id,
      name,
      key,
      repository: repository.fullName,
      canStart: capabilities.includes("startJob"),
    })),
  ),
  start_job: tool(
    "Start a coding agent on a repository. It works in its own checkout and delivers one pull request. Returns at once; follow it with read_job. Repeat a call that failed with the same idempotencyKey.",
    startJobInput
      .pick({
        projectId: true,
        title: true,
        task: true,
        profileId: true,
        baseBranch: true,
        priority: true,
      })
      .extend({ idempotencyKey: z.string().min(1).max(200).optional() }),
    false,
    async (hub, by, { idempotencyKey, ...input }) =>
      brief(await readJob(hub, by, (await startJob(hub, by, input, idempotencyKey)).job.id)),
  ),
  list_jobs: tool(
    "Jobs, newest first.",
    z.object({ projectId: z.string().optional(), running: z.boolean().default(true) }),
    true,
    async (hub, by, { projectId, running }) =>
      (
        await listJobs(hub, by, {
          ...(projectId && { projectId }),
          ...(running && { states: runningStates }),
          limit: 50,
        })
      ).jobs.map(({ id, name, title, state, reason }) => ({ id, name, title, state, reason })),
  ),
  read_job: tool(
    "A job's state, result and pull request, with its latest messages.",
    jobId,
    true,
    async (hub, by, { jobId: id }) => {
      const [job, events] = [
        await readJob(hub, by, id),
        await readJobEvents(hub, by, id, { limit: 100 }),
      ];
      return {
        ...brief(job),
        latest: events
          .filter((e) => ["message", "error", "request"].includes(e.type))
          .slice(-5)
          .map((e) => ({ type: e.type, text: e.data.text ?? e.data.message ?? e.data.title })),
      };
    },
  ),
  message_job: tool(
    "Steer a running job, or send a finished one back to its branch.",
    jobId.extend({ text: z.string().trim().min(1).max(50_000) }),
    false,
    async (hub, by, { jobId: id, text }) => {
      const job = await readJob(hub, by, id);
      await (job.steps.includes("followUp") ? followUpJob : messageJob)(hub, by, id, text);
      return { sent: true };
    },
  ),
  cancel_job: tool("Stop a job.", jobId, false, async (hub, by, { jobId: id }) => {
    await cancelJob(hub, by, id);
    return { canceled: true };
  }),
};
const brief = ({
  id,
  name,
  state,
  reason,
  summary,
  error,
  openRequests,
  change,
}: Awaited<ReturnType<typeof readJob>>) => ({
  id,
  name,
  state,
  reason,
  summary,
  error,
  openRequests,
  pullRequest: change.url,
  checks: change.checks,
  blockers: change.blockers,
});

const message = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).default({}),
});
const call = z.object({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).default({}),
});
class RpcError extends Error {
  readonly code: number;
  constructor(code: number, text: string) {
    super(text);
    this.code = code;
  }
}

async function answer(
  hub: Hub,
  by: Principal,
  method: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: versions.find((v) => v === params.protocolVersion) ?? versions[0],
        capabilities: { tools: {} },
        serverInfo: { name: "lictory-shift", title: "Lictory Shift", version: "0.0.0" },
      };
    case "ping":
      return {};
    case "tools/list":
      return {
        tools: Object.entries(tools).map(([name, t]) => ({
          name,
          description: t.description,
          inputSchema: z.toJSONSchema(t.input, { io: "input" }),
          annotations: { readOnlyHint: t.readOnly, openWorldHint: false },
        })),
      };
    case "tools/call": {
      const { name, arguments: given } = call.parse(params);
      const chosen = Object.hasOwn(tools, name) ? tools[name]! : null;
      if (!chosen) throw new RpcError(-32602, `There is no tool ${name}.`);
      const input = chosen.input.safeParse(given);
      const text = (value: string, isError = false) => ({
        content: [{ type: "text", text: value }],
        ...(isError && { isError }),
      });
      if (!input.success) return text(z.prettifyError(input.error), true);
      try {
        return text(JSON.stringify(await chosen.run(hub, by, input.data as never)));
      } catch (error) {
        // The agent can act on a refusal; anything else is ours.
        if (error instanceof ShiftError) {
          if (error.kind === "forbidden")
            await auditOnce(
              hub,
              by,
              "access.refuse",
              { kind: "tool", id: name },
              { minutes: 1, data: { reason: error.message }, outcome: "refused" },
            );
          return text(error.message, true);
        }
        throw error;
      }
    }
    default:
      throw new RpcError(-32601, `There is no method ${method}.`);
  }
}

export const mcp = router()
  .get("/mcp", (c) => c.body(null, 405, { allow: "POST" }))
  .post("/mcp", async (c) => {
    const by = await principalOf(c.var.hub, c.var.auth, c.req.raw.headers, "POST");
    // Agents hold tokens. A browser's session never drives this.
    if (!by.token) throw new ShiftError("unauthenticated", "Use an API token.");
    const read = message.safeParse(await c.req.json().catch(() => null));
    if (!read.success)
      return c.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Send one JSON-RPC 2.0 message." },
        },
        400,
      );
    const { id, method, params } = read.data;
    if (id === undefined) return c.body(null, 202);
    try {
      return c.json({
        jsonrpc: "2.0",
        id,
        result: (await answer(c.var.hub, by, method, params)) as object,
      });
    } catch (error) {
      if (error instanceof RpcError)
        return c.json({ jsonrpc: "2.0", id, error: { code: error.code, message: error.message } });
      if (error instanceof z.ZodError)
        return c.json({
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: z.prettifyError(error) },
        });
      throw error;
    }
  });
