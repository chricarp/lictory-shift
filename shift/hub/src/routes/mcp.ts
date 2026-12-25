import { fieldProblem } from "@lictory/shift-contracts/automation";
import { startJobInput } from "@lictory/shift-contracts/api";
import { z } from "zod";
import { auditOnce, auditRead } from "../auth/audit.ts";
import { principalOf } from "../auth/principal.ts";
import { tokenAllows, type Principal } from "../domain/access.ts";
import { ShiftError, type Hub } from "../domain/core.ts";
import { start } from "../domain/adopt.ts";
import { cancelJob, messageJob } from "../domain/jobs.ts";
import { listProjects } from "../domain/projects.ts";
import { listAgents } from "../domain/models.ts";
import { readDiff } from "../domain/work.ts";
import { listRequests, listJobs, readJob, readJobEvents, runningStates } from "../domain/views.ts";
import packageInfo from "../../package.json" with { type: "json" };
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
): Tool => ({ description, input: input.strict(), readOnly, run });
const jobId = z.object({ jobId: z.string().describe("Job name (PAY-12) or id") });
const once = z.string().min(1).max(200).optional();
async function projectId(hub: Hub, by: Principal, key: string) {
  const found = (await listProjects(hub, by)).find(
    (p) => p.id === key || p.key === key.toUpperCase(),
  );
  if (!found) throw new ShiftError("not_found", "Choose a project from list_projects.");
  return found.id;
}

const tools: Record<string, Tool> = {
  list_projects: tool(
    "Visible projects and whether you can start jobs in each.",
    z.object({}),
    true,
    async (hub, by) =>
      (await listProjects(hub, by)).map(({ id, name, key, repository, capabilities }) => ({
        id,
        name,
        key,
        repository: repository.fullName,
        canStart: capabilities.includes("startJob"),
      })),
  ),
  list_agents: tool(
    "Agents and availability for a project key or id.",
    z.object({ projectId: z.string() }),
    true,
    async (hub, by, input) =>
      (await listAgents(hub, by, false, await projectId(hub, by, input.projectId))).map(
        ({ id, name, codingTool, model, problem, wait }) => ({
          id,
          name,
          codingTool,
          model,
          problem,
          wait,
        }),
      ),
  ),
  diff_job: tool(
    "The job's diff, including its latest checkpoint.",
    jobId,
    true,
    async (hub, by, input) => {
      const { id } = await readJob(hub, by, input.jobId);
      const diff = await readDiff(hub, by, id);
      await auditRead(hub, by, "diff", id);
      return diff;
    },
  ),
  start_job: tool(
    "Start a job by project key or id and optional agent name or id (agentId). With pull it repairs that pull request on its own branch. Follow with read_job. Reuse idempotencyKey after a lost response.",
    startJobInput
      .pick({
        projectId: true,
        title: true,
        task: true,
        agentId: true,
        baseBranch: true,
        pull: true,
      })
      .extend({ idempotencyKey: once }),
    false,
    async (hub, by, { idempotencyKey, ...input }) => {
      input.projectId = await projectId(hub, by, input.projectId);
      if (input.agentId) {
        const agents = await listAgents(hub, by, false, input.projectId);
        const agent = agents.find((a) => a.id === input.agentId || a.name === input.agentId);
        if (!agent) throw new ShiftError("not_found", "Choose an agent from list_agents.");
        input.agentId = agent.id;
      }
      return brief(await readJob(hub, by, (await start(hub, by, input, idempotencyKey)).job.id));
    },
  ),
  list_jobs: tool(
    "Jobs, newest first.",
    z.object({
      projectId: z.string().optional(),
      running: z.boolean().default(true),
      cursor: z.string().optional(),
      search: z.string().max(200).optional(),
    }),
    true,
    async (hub, by, { projectId: key, running, cursor, search }) => {
      const { jobs, next } = await listJobs(hub, by, {
        ...(key && { projectId: await projectId(hub, by, key) }),
        ...(running && { states: runningStates }),
        ...(cursor && { before: cursor }),
        ...(search && { search }),
        limit: 50,
      });
      return {
        jobs: jobs.map(({ id, name, title, state, reason }) => ({
          id,
          name,
          title,
          state,
          reason,
        })),
        next,
      };
    },
  ),
  read_job: tool(
    "A job's result, publication state, review, checks, merge blockers and latest messages.",
    jobId,
    true,
    async (hub, by, { jobId: id }) => {
      const job = await readJob(hub, by, id);
      const events = await readJobEvents(hub, by, job.id, { limit: 100 });
      await auditRead(hub, by, "transcript", job.id);
      return {
        ...brief(job),
        change: job.change,
        requests: await listRequests(hub, by, { jobId: job.id, open: true }),
        latest: events
          .filter((e) => !e.data.partial)
          .filter((e) => ["message", "error", "request"].includes(e.type))
          .slice(-5)
          .map((e) => ({ type: e.type, text: e.data.text ?? e.data.message ?? e.data.title })),
      };
    },
  ),
  message_job: tool(
    "Steer a running job, or send a finished one back to its branch. Never answers what the agent asks: with waitsForAnswer the agent reads it after a person's answer.",
    jobId.extend({ idempotencyKey: once, text: z.string().trim().min(1).max(50_000) }),
    false,
    async (hub, by, { jobId: id, text, idempotencyKey }) => {
      const job = await readJob(hub, by, id);
      const waitsForAnswer = await messageJob(hub, by, job.id, text, idempotencyKey);
      return { sent: true, ...(waitsForAnswer && { waitsForAnswer }) };
    },
  ),
  cancel_job: tool("Stop a job.", jobId, false, async (hub, by, { jobId: id }) => {
    await cancelJob(hub, by, (await readJob(hub, by, id)).id);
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
  branch: change.branch,
  head: change.headSha,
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
        serverInfo: { name: "lictory-shift", title: "Lictory Shift", version: packageInfo.version },
      };
    case "ping":
      return {};
    case "tools/list":
      return {
        tools: Object.entries(tools)
          .filter(([name, t]) =>
            tokenAllows(by, t.readOnly && name !== "list_agents" ? "readProject" : "startJob"),
          )
          .map(([name, t]) => ({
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
      const problem = fieldProblem(given, input.data);
      if (problem) return text(problem, true);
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
