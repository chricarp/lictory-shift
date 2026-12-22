import { z } from "zod";
import type { HeadersList } from "@lictory/shift-contracts/workspaces";

// What a workspace offers of the engine: this job's conversation, files and terminal. The profile,
// permissions, other threads, projects, settings, sign-ins, pushes and pull requests are Shift's, so
// everything not named here is refused, also what the next engine adds. This guards the engine's own
// interface. Someone in the terminal can talk to the engine directly, as the agent can: what must hold
// against them is outside the sandbox. The gateway holds model and budget, the node the network, and
// only the supervisor can push.
const calls = new Set([
  "assets.createUrl",
  "assets.persistChatAttachments",
  "attachments.createUploadUrl",
  "attachments.delete",
  "filesystem.getMetadata",
  "orchestration.dispatchCommand",
  "orchestration.getArchivedShellSnapshot",
  "orchestration.getFullThreadDiff",
  "orchestration.getNativeChildWork",
  "orchestration.getOlderSettledThreads",
  "orchestration.getThreadFamily",
  "orchestration.getThreadLinkMetadata",
  "orchestration.getThreadProjection",
  "orchestration.getThreadTitles",
  "orchestration.getTurnDiff",
  "orchestration.getTurnItem",
  "orchestration.getWorkflowScript",
  "orchestration.getWorktreeThreadIds",
  "orchestration.searchThread",
  "orchestration.searchThreadStream",
  "orchestration.searchThreads",
  "orchestration.stopWorkflow",
  "orchestration.subscribeCommandOutput",
  "orchestration.subscribePromptSuggestion",
  "orchestration.subscribeShell",
  "orchestration.subscribeThread",
  "peerLinks.names",
  "preview.list",
  "preview.reportProfiles",
  "projects.listEntries",
  "projects.listIgnoredFiles",
  "projects.readFile",
  "projects.searchContents",
  "projects.searchEntries",
  "projects.writeFile",
  "review.getBranchCommits",
  "review.getDiffFileContents",
  "review.getDiffPreview",
  "scheduledTasks.subscribe",
  "server.getConfig",
  "server.getProviderRuntimeModeLimits",
  "server.getSettings",
  "server.probe",
  "server.refreshProviders",
  "server.reportClientActivity",
  "subscribeDiscoveredLocalServers",
  "subscribeHtmlPreviewTheme",
  "subscribePreviewEvents",
  "subscribeProjectClones",
  "subscribeServerConfig",
  "subscribeServerLifecycle",
  "subscribeTerminalMetadata",
  "subscribeVcsBranch",
  "subscribeVcsStatus",
  "subscribeWorktreeSetup",
  "terminal.attach",
  "terminal.clear",
  "terminal.close",
  "terminal.observe",
  "terminal.open",
  "terminal.resize",
  "terminal.write",
  "vcs.listRefs",
  "vcs.refreshBranch",
  "vcs.refreshStatus",
]);

const id = z.string().min(1).max(200);
const command = { commandId: id, threadId: id };
const context = z.object({ records: z.array(z.unknown()) }).loose();
const attachments = z.array(z.object({ name: z.string().optional() }).loose()).max(200);
const message = z.object({
  ...command,
  type: z.literal("message.dispatch"),
  messageId: id,
  text: z.string(),
  context: context.optional(),
  attachments,
  titleSeed: z.string().optional(),
  sourcePlanRef: z.unknown().optional(),
  manualContinuationOfRunId: id.optional(),
  steerFollowUpOfRunId: id.optional(),
  steerFollowUpAfterRunOrdinal: z.number().optional(),
  deliveryIntent: z.string().optional(),
  explicitQueue: z.literal(true).optional(),
  freshContext: z.boolean().optional(),
  dispatchMode: z.object({
    type: z.enum(["steer_active", "restart_active", "queue_after_active", "start_immediately"]),
    targetRunId: id.optional(),
  }),
});
// Fields not named are dropped: the thread keeps its model, and a message is always from this person.
const commands = z.discriminatedUnion("type", [
  message,
  z.object({
    ...command,
    type: z.literal("queued-run.edit"),
    runId: id,
    text: z.string(),
    context: context.optional(),
    attachments: attachments.optional(),
  }),
  z.object({
    ...command,
    type: z.literal("runtime-request.respond"),
    requestId: id,
    decision: z.string().max(40).optional(),
    feedback: z.string().optional(),
    answers: z.unknown().optional(),
    attachmentsByQuestionId: z.unknown().optional(),
  }),
  z.strictObject({
    ...command,
    type: z.literal("thread.metadata.update"),
    title: z.string().optional(),
    regenerateTitle: z.boolean().optional(),
  }),
  ...(
    [
      "checkpoint.rollback",
      "queue.resume",
      "queued-message.promote-to-steer",
      "queued-run.cancel",
      "queued-run.reorder",
      "queued-run.start",
      "run.interrupt",
      "subagent.stop",
      "thread.interaction-mode.set",
      "thread.mark-unread",
      "thread.user-input.dismiss",
      "thread.visit",
    ] as const
  ).map((type) => z.looseObject({ ...command, type: z.literal(type) })),
]);
const quiet = new Set(["thread.mark-unread", "thread.visit"]);

/** What somebody does, for the job's log. */
export type Deed = {
  name: string;
  input?: Record<string, unknown>;
  message?: { text: string; commandId: string; more?: Record<string, unknown> };
};
const optional = (value: Record<string, unknown>) => {
  const said = Object.entries(value).filter(([, v]) => v !== undefined);
  return said.length ? { input: Object.fromEntries(said) } : {};
};

/** The request as the engine may have it, and what to record before it does. Null: refused. */
export function admit(tag: unknown, payload: unknown): { payload: unknown; deed?: Deed } | null {
  if (typeof tag !== "string" || !calls.has(tag)) return null;
  if (tag === "orchestration.dispatchCommand") {
    const parsed = commands.safeParse(payload);
    if (!parsed.success) return null;
    const { data } = parsed;
    const { type } = data;
    if (type === "message.dispatch") {
      const { text, commandId } = data;
      const files = data.attachments.map((a) => a.name ?? "file");
      const more = {
        ...(files.length && { attachments: files }),
        ...(data.context && { context: data.context.records }),
      };
      return {
        payload: { ...data, createdBy: "user", creationSource: "web" },
        deed: { name: type, message: { text, commandId, more } },
      };
    }
    if (quiet.has(type)) return { payload: data };
    const { decision, feedback, answers, text, title } = data as Record<string, unknown>;
    return {
      payload: data,
      deed: { name: type, ...optional({ decision, feedback, answers, text, title }) },
    };
  }
  // Terminal input can hold passwords: the log says that somebody used the shell, never what they typed.
  if (/^terminal\.(attach|open|write)$/.test(tag))
    return { payload, deed: { name: "terminal.open" } };
  if (tag === "projects.writeFile") {
    const path = (payload as { relativePath?: unknown } | null)?.relativePath;
    return { payload, deed: { name: tag, input: { path: String(path).slice(0, 1000) } } };
  }
  if (/^terminal\.close$|^orchestration\.stop/.test(tag)) return { payload, deed: { name: tag } };
  return { payload };
}

/** The engine's HTTP interface can do all that its calls can, so it is held to the same. */
export function mayRequest(method: string, path: string, websocket: boolean): boolean {
  const raw = path.split("?", 1)[0]!;
  // One spelling only: no dot segments, backslashes or a second slash that the engine reads otherwise.
  if (!raw.startsWith("/") || raw.includes("//") || new URL(raw, "http://engine").pathname !== raw)
    return false;
  if (websocket) return raw === "/ws";
  if (method === "POST")
    return raw === "/api/auth/websocket-ticket" || raw.startsWith("/api/attachments/upload/");
  if (method !== "GET" && method !== "HEAD") return false;
  return (
    !/^\/(?:api|mcp|oauth|\.well-known)(?:\/|$)/i.test(decodeURIComponent(raw)) ||
    raw === "/.well-known/t3/environment" ||
    raw === "/api/auth/session" ||
    raw === "/api/projects" ||
    /^\/api\/(?:assets|orchestration)\//.test(raw)
  );
}

const incoming =
  /^(?:accept|accept-language|content-type|range|if-range|x-t3-orchestration-protocol)$/;
const outgoing =
  /^(?:content-type|content-disposition|content-range|accept-ranges|content-encoding|x-t3-orchestration-protocol)$/;
export function pass(entries: HeadersList, way: "in" | "out") {
  const allow = way === "in" ? incoming : outgoing;
  const hop = entries
    .filter(([k]) => k.toLowerCase() === "connection")
    .flatMap(([, v]) => v.toLowerCase().split(/\s*,\s*/));
  return entries.filter(([k]) => allow.test(k) && !hop.includes(k));
}
