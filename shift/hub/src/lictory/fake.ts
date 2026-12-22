import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { z } from "zod";

// v1 request fixtures transcribed from Lictory factory/protocol.ts. Reject
// unknown fields as well, so extensions to Shift cannot accidentally leak.
const str = (n: number) => z.string().max(n);
const short = str(400);
const count = z.int().nonnegative();
const legacy = ["claude-code", "codex", "opencode", "gemini", "lictory"] as const;
const harnesses = [...legacy, "copilot", "antigravity", "grok", "kiro", "pi", "acp"] as const;
const report = (accepted: readonly string[]) =>
  z.strictObject({
    os: str(40),
    arch: str(40),
    version: str(40),
    hostname: str(200).optional(),
    harnesses: z
      .array(
        z.strictObject({
          id: z.enum(accepted),
          version: str(80).nullable(),
          permissions: str(40).optional(),
        }),
      )
      .max(accepted.length),
    labels: z.array(str(40).min(1)).max(20).optional(),
    maxSessions: z.int().min(1).max(64),
    isolation: z.enum(["host", "container"]),
  });
const machine = report(legacy);
const leased = z.strictObject({ leaseToken: str(200).min(1) });
const usage = z
  .strictObject({
    inputTokens: count.max(1e12),
    outputTokens: count.max(1e12),
    turns: count.max(1e6),
    model: str(200).min(1).optional(),
    costUsd: z.number().min(0).max(1e6).optional(),
  })
  .optional();
const wait = count.max(25);
const payloads = {
  message: z.strictObject({ text: str(24000) }),
  reasoning: z.strictObject({ text: str(24000) }),
  summary: z.strictObject({ text: str(24000) }),
  status: z.strictObject({ phase: str(80), message: str(1000).optional() }),
  command: z.strictObject({
    command: str(8000),
    callId: short.optional(),
    output: str(16000).optional(),
    exitCode: z.int().nullable().optional(),
    durationMs: count.optional(),
  }),
  tool_call: z.strictObject({
    callId: short,
    name: short,
    input: z.unknown().optional(),
    summary: short.optional(),
  }),
  tool_result: z.strictObject({
    callId: short,
    output: str(16000).optional(),
    isError: z.boolean().optional(),
  }),
  file_change: z.strictObject({
    changes: z
      .array(
        z.strictObject({
          path: str(1000),
          kind: z.enum(["add", "modify", "delete", "rename"]),
          additions: count.optional(),
          deletions: count.optional(),
        }),
      )
      .max(200),
    diff: str(16000).optional(),
  }),
  approval_request: z.strictObject({
    requestId: str(200).min(1),
    title: str(300).min(1),
    tool: short.optional(),
    input: z.unknown().optional(),
    reason: str(2000).optional(),
    forCallId: str(200).min(1).optional(),
  }),
  error: z.strictObject({ message: str(4000), retryable: z.boolean().optional() }),
};
const event = z.strictObject({
  type: z.enum(Object.keys(payloads) as (keyof typeof payloads)[]),
  seq: z.int().positive(),
  at: z.iso.datetime().optional(),
  data: z.record(z.string(), z.unknown()),
});
const completion = leased.extend({
  outcome: z.enum(["completed", "failed"]),
  lastSeq: count,
  branch: str(250).optional(),
  headSha: z
    .string()
    .regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i)
    .optional(),
  usage,
  summary: str(12000).optional(),
  error: str(4000).optional(),
});
export async function server() {
  const token = randomUUID();
  const credential = "lcr_" + randomUUID();
  const sessionId = randomUUID();
  const leaseToken = randomUUID();
  const repository = {
    url: "https://git.example.test/acme/payments",
    branch: "work/task",
    baseBranch: "main",
  };
  const expires = () => new Date(Date.now() + 90000).toISOString();
  const task = {
    sessionId,
    leaseToken,
    leaseExpiresAt: expires(),
    organizationId: randomUUID(),
    attempt: 1,
    agent: {
      id: randomUUID(),
      name: "Doc",
      handle: "doc",
      model: null as string | null,
      harness: "claude-code",
      instructions: "Keep the tests.",
      access: "write",
    },
    requestedBy: { id: randomUUID(), name: "Alex" },
    workItem: null,
    title: "Round totals",
    prompt: "Fix the rounding",
    repository,
    lictory: {
      token: randomUUID(),
      url: "https://example.test",
      mcpUrl: "https://example.test/api/mcp",
    },
    modelProxy: false,
    inputCursor: 0,
  };
  const state = {
    token,
    task,
    enhanced: false,
    jobUrl: "",
    replays: 0,
    registered: false,
    personal: false,
    organizationName: undefined as string | undefined,
    held: true,
    queued: true,
    offline: false,
    revoked: false,
    lose: "",
    gap: false,
    requests: 0,
    claims: 0,
    starts: 0,
    beats: [] as z.infer<typeof machine>[],
    auth: null as null | { username: string; password: string; expiresAt: string | null },
    inputs: [] as { seq: number; kind: string; data: Record<string, unknown> }[],
    events: [] as z.infer<typeof event>[],
    completions: [] as z.infer<typeof completion>[],
    invalid: [] as string[],
  };
  const http = createServer(async (req, res) => {
    const path = req.url!.slice("/api/runner/v1/".length);
    const send = (data: unknown, status = 200) => {
      if (state.lose === path.split("/").at(-1)) {
        state.lose = "";
        res.destroy();
        return;
      }
      res
        .writeHead(status, { "content-type": "application/json", connection: "close" })
        .end(JSON.stringify(data));
    };
    try {
      state.requests++;
      if (req.method !== "POST" || !req.url?.startsWith("/api/runner/v1/")) throw Error();
      const parts: Buffer[] = [];
      for await (const buf of req) parts.push(buf);
      const body: unknown = JSON.parse(Buffer.concat(parts).toString());
      if (state.offline) return send({}, 503);
      if (path === "register") {
        const register = machine
          .extend({ token: str(200).min(1), name: str(80).min(1) })
          .parse(body);
        if (register.token !== state.token) return send({ error: { kind: "used" } }, 400);
        state.token = randomUUID();
        state.registered = true;
        return send({
          credential,
          personal: state.personal,
          organizationId: task.organizationId,
          organizationName: state.organizationName,
          name: "Shift",
          runnerId: randomUUID(),
        });
      }
      if (!state.registered || req.headers.authorization !== "Bearer " + credential) throw Error();
      if (state.revoked) return send({ error: { kind: "revoked" } }, 401);
      if (path === "heartbeat") {
        const accepted = report(state.enhanced ? harnesses : legacy);
        const message = accepted
          .extend({
            sessions: z
              .array(
                z.strictObject({
                  sessionId: z.literal(sessionId),
                  leaseToken: z.literal(leaseToken),
                }),
              )
              .max(64),
          })
          .parse(body);
        state.beats.push(
          accepted.parse(
            Object.fromEntries(Object.entries(message).filter(([k]) => k !== "sessions")),
          ),
        );
        return send({
          ...(state.enhanced && {
            capabilities: {
              harnesses,
              headSha: true,
              jobUrl: true,
              requestClosed: true,
              completionReceipt: true,
            },
          }),
          serverTime: new Date().toISOString(),
          leases: message.sessions.map(() => ({
            sessionId,
            status: state.held ? "running" : "canceled",
            held: state.held,
            leaseExpiresAt: state.held ? expires() : null,
          })),
        });
      }
      if (path === "claim") {
        z.strictObject({ wait }).parse(body);
        state.claims++;
        if (
          !state.queued ||
          !state.beats.at(-1)?.harnesses.some((h) => h.id === task.agent.harness)
        )
          return send(null, 204);
        state.queued = false;
        return send(task);
      }
      if (
        !path.startsWith("sessions/" + sessionId + "/") ||
        leased.loose().parse(body).leaseToken !== leaseToken
      )
        throw Error();
      if (!state.held && state.enhanced && path.endsWith("/complete")) {
        const result = completion.parse(body);
        if (JSON.stringify(result) === JSON.stringify(state.completions.at(-1))) {
          state.replays++;
          return send({ status: result.outcome });
        }
      }
      if (!state.held) return send({ error: { kind: "lease_lost" } }, 409);
      const gap = () => send({ error: { kind: "sequence_gap", acked: state.events.length } }, 409);
      switch (path.split("/").at(-1)) {
        case "workspace":
          leased.parse(body);
          return send({ repository: { ...repository, auth: state.auth } });
        case "start":
          leased.parse(body);
          state.starts++;
          return send({ status: "running" });
        case "inputs": {
          const { after } = leased.extend({ after: count, wait }).parse(body);
          return send({
            status: "running",
            inputs: state.inputs
              .filter((i) => i.seq > after)
              .map((i) => ({ ...i, at: new Date().toISOString() })),
          });
        }
        case "events": {
          const { events, jobUrl } = leased
            .extend({
              jobUrl: z.url().max(2048).optional(),
              events: z.array(event).min(1).max(200),
              usage,
            })
            .parse(body);
          if (jobUrl) {
            if (!state.enhanced || !/^https:\/\/[^/?#@]+\/jobs\/[\w-]+$/.test(jobUrl))
              throw Error();
            state.jobUrl = jobUrl;
          }
          if (Buffer.byteLength(JSON.stringify(events)) > 512 * 1024) throw Error();
          if (state.gap) {
            state.gap = false;
            state.events.length = 0;
            return gap();
          }
          for (const e of events) {
            if (state.enhanced && e.type === "status" && e.data.phase === "request_closed")
              payloads.status.extend({ requestId: str(200).min(1) }).parse(e.data);
            else payloads[e.type].parse(e.data);
            if (Buffer.byteLength(JSON.stringify(e.data)) > 16384) throw Error();
            if (e.seq > state.events.length + 1) return gap();
            if (e.seq === state.events.length + 1) state.events.push(e);
          }
          return send({ acked: state.events.length, status: "running" });
        }
        case "complete": {
          const result = completion.parse(body);
          if (result.headSha && (!state.enhanced || !result.branch)) throw Error();
          if (result.lastSeq !== state.events.length) return gap();
          state.completions.push(result);
          state.held = false;
          return send({ status: result.outcome });
        }
        default:
          throw Error();
      }
    } catch {
      state.invalid.push(path);
      send({}, 400);
    }
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const addr = http.address();
  if (!addr || typeof addr === "string") throw Error();
  return Object.assign(state, { url: "http://127.0.0.1:" + addr.port, close: () => http.close() });
}
