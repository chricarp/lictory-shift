import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { z } from "zod";

// v1 request fixtures transcribed from Lictory factory/protocol.ts. Reject
// unknown fields as well, so extensions to Shift cannot accidentally leak.
const str = (n: number) => z.string().max(n);
const short = str(400);
const count = z.int().nonnegative();
const harness = z.enum(["claude-code", "codex", "opencode", "gemini", "lictory"]);
const machine = z.strictObject({
  os: str(40),
  arch: str(40),
  version: str(40),
  hostname: str(200).optional(),
  harnesses: z
    .array(
      z.strictObject({
        id: harness,
        version: str(80).nullable(),
        permissions: str(40).optional(),
      }),
    )
    .max(20),
  labels: z.array(str(40).min(1)).max(20).optional(),
  maxSessions: z.int().min(1).max(64),
  isolation: z.enum(["host", "container"]),
});
const workWait = z.strictObject({
  text: str(400).trim().min(1),
  until: z.iso.datetime().nullable(),
});
const fleet = z.strictObject({
  url: z.url({ protocol: /^https?$/ }).max(500),
  rules: z.strictObject({
    approval: z.boolean(),
    fourEyes: z.boolean(),
    checks: z.boolean(),
    protectedPaths: z.boolean(),
    requiredChecks: z.array(str(200).min(1)).max(50).optional(),
  }),
  agents: z
    .array(
      z.strictObject({
        id: str(160).min(1),
        name: str(80).min(1),
        harness: str(80).min(1),
        model: str(200).min(1).nullable(),
        minutes: z.int().positive(),
        wait: workWait.nullable(),
      }),
    )
    .max(100),
  repositories: z
    .array(z.strictObject({ url: str(500).nullable(), waits: z.record(str(160), workWait) }))
    .max(500),
});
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
  status: z.strictObject({
    phase: str(80),
    message: str(1000).optional(),
    requestId: str(200).min(1).optional(),
    until: z.iso.datetime().optional(),
    outcome: z.enum(["answered", "withdrawn"]).optional(),
    by: str(200).optional(),
  }),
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
/** Waits as a long poll does. */
async function comes(it: () => unknown, seconds: number) {
  for (const end = Date.now() + seconds * 1000; !it() && Date.now() < end;)
    await new Promise((resolve) => setTimeout(resolve, 10));
}
export async function server() {
  const token = randomUUID();
  const credential = "lcr_" + randomUUID();
  const sessionId = randomUUID();
  const repository = {
    url: "https://git.example.test/acme/payments",
    branch: "work/task",
    baseBranch: "main",
  };
  const expires = () => new Date(Date.now() + 90000).toISOString();
  const task = {
    sessionId,
    leaseToken: "",
    leaseExpiresAt: "",
    organizationId: randomUUID(),
    attempt: 1,
    agent: {
      id: randomUUID(),
      name: "Doc",
      handle: "doc",
      model: null,
      harness: null,
      fleetAgentId: "",
      instructions: "Keep the tests.",
      access: "write",
    },
    requestedBy: { id: randomUUID(), name: "Alex" },
    workItem: null as null | { id: string; key: string; title: string },
    title: "Round totals",
    prompt: "Fix the rounding",
    guidance: "You work in a Lictory session. Keep the tests.",
    readOnly: undefined as boolean | undefined,
    sessionUrl: undefined as string | undefined,
    repository: repository as null | (Omit<typeof repository, "url"> & { url: string | null }),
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
    old: false,
    status: "running",
    waitingOnAnswer: false,
    returned: [] as { text: string; until: string | null }[],
    /** Requests to its MCP tools: with which token, and what was sent. */
    tools: [] as { token: string; method: string; body: string }[],
    jobUrl: "",
    replays: 0,
    registered: false,
    personal: false,
    organizationName: "Northwind",
    linked: [] as { url: string; baseBranch: string | null }[],
    revocations: 0,
    /** What happens elsewhere while it registers a runner. */
    onRegister: async (): Promise<unknown> => undefined,
    onBeat: async (): Promise<unknown> => undefined,
    held: true,
    queued: true,
    offline: false,
    revoked: false,
    /** A sign-on layer in front of the server answers instead of it. */
    walled: false,
    unreadable: false,
    lose: "",
    gap: false,
    requests: 0,
    claims: 0,
    starts: 0,
    beats: [] as (z.infer<typeof machine> & { fleet: z.infer<typeof fleet> })[],
    auth: null as null | { username: string; password: string; expiresAt: string | null },
    inputs: [] as { seq: number; kind: string; data: Record<string, unknown> }[],
    events: [] as z.infer<typeof event>[],
    completions: [] as z.infer<typeof completion>[],
    usages: [] as unknown[],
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
      if (req.url === "/api/mcp") {
        const sent: Buffer[] = [];
        for await (const buf of req) sent.push(buf);
        state.tools.push({
          token: req.headers.authorization?.replace("Bearer ", "") ?? "",
          method: req.method!,
          body: Buffer.concat(sent).toString(),
        });
        return res
          .writeHead(200, { "content-type": "application/json", "set-cookie": "secret=1" })
          .end('{"jsonrpc":"2.0","id":1,"result":{}}');
      }
      if (req.method !== "POST" || !req.url?.startsWith("/api/runner/v1/")) throw Error();
      const parts: Buffer[] = [];
      for await (const buf of req) parts.push(buf);
      const sent = Buffer.concat(parts);
      if (path === "heartbeat" && sent.length > 256 * 1024) return send({}, 413);
      const body: unknown = JSON.parse(sent.toString());
      if (state.offline) return send({}, 503);
      if (state.walled)
        return res
          .writeHead(401, { "content-type": "text/html", connection: "close" })
          .end("<h1>Sign in</h1>");
      if (state.old && ["registration", "revoke"].includes(path)) return send({}, 404);
      if (path === "registration") {
        const { token } = z.strictObject({ token: str(200).min(1) }).parse(body);
        if (token !== state.token) return send({ error: { kind: "revoked" } }, 401);
        return send({
          organizationId: task.organizationId,
          organizationName: state.organizationName,
          personal: state.personal,
          repositories: state.linked,
        });
      }
      if (path === "register") {
        const register = machine
          .extend({ token: str(200).min(1), name: str(80).min(1) })
          .parse(body);
        if (register.token !== state.token) return send({ error: { kind: "used" } }, 400);
        state.token = randomUUID();
        state.registered = true;
        await state.onRegister();
        return send({
          credential,
          organizationId: task.organizationId,
          organizationName: state.organizationName,
          name: "Shift",
          runnerId: randomUUID(),
        });
      }
      if (!state.registered || req.headers.authorization !== "Bearer " + credential) throw Error();
      if (state.revoked) return send({ error: { kind: "revoked" } }, 401);
      if (path === "revoke") {
        state.revocations++;
        state.registered = false;
        return send({});
      }
      if (path === "heartbeat") {
        const { sessions, ...beat } = machine
          .extend({
            fleet,
            sessions: z
              .array(z.strictObject({ sessionId: z.literal(sessionId), leaseToken: str(200) }))
              .max(256),
          })
          .parse(body);
        state.beats.push(beat);
        await state.onBeat();
        return send({
          serverTime: new Date().toISOString(),
          leases: sessions.map((s) => {
            const held = state.held && s.leaseToken === task.leaseToken;
            return {
              sessionId,
              status: state.status,
              held,
              leaseExpiresAt: held ? expires() : null,
            };
          }),
        });
      }
      if (path === "claim") {
        const { wait: seconds } = z.strictObject({ wait }).parse(body);
        state.claims++;
        // What each repository waits for is the server's to heed. Here Shift is asked again.
        const offered = () =>
          state.queued &&
          state.beats.at(-1)?.fleet.agents.some((a) => a.id === task.agent.fleetAgentId && !a.wait);
        await comes(offered, seconds);
        if (!offered()) return send(null, 204);
        state.queued = false;
        // Every claim begins its log anew, under a new lease.
        state.events = [];
        state.held = true;
        state.status = "assigned";
        Object.assign(task, { leaseToken: randomUUID(), leaseExpiresAt: expires() });
        return send(task);
      }
      if (
        !path.startsWith("sessions/" + sessionId + "/") ||
        leased.loose().parse(body).leaseToken !== task.leaseToken
      )
        throw Error();
      if (!state.held && path.endsWith("/complete")) {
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
          if (state.unreadable) return send({ error: { kind: "invalid" } }, 400);
          return send({ repository: task.repository && { ...task.repository, auth: state.auth } });
        case "start":
          leased.parse(body);
          state.starts++;
          state.status = "running";
          return send({ status: "running" });
        case "inputs": {
          const sent = leased.extend({ after: count, wait }).parse(body);
          const { after } = sent;
          await comes(() => state.inputs.some((i) => i.seq > after), sent.wait);
          return send({
            status: state.status,
            waitingOnAnswer: state.waitingOnAnswer,
            inputs: state.inputs
              .filter((i) => i.seq > after)
              .map((i) => ({ ...i, at: new Date().toISOString() })),
          });
        }
        case "events": {
          const {
            events,
            jobUrl,
            usage: used,
          } = leased
            .extend({
              jobUrl: z.url().max(2048).optional(),
              events: z.array(event).min(1).max(200),
              usage,
            })
            .parse(body);
          if (used) state.usages.push(used);
          if (jobUrl) {
            if (!/^https?:\/\/[^/?#@]+\/jobs\/[\w-]+$/.test(jobUrl)) throw Error();
            state.jobUrl = jobUrl;
          }
          if (Buffer.byteLength(JSON.stringify(events)) > 512 * 1024) throw Error();
          if (state.gap) {
            state.gap = false;
            state.events.length = 0;
            return gap();
          }
          for (const e of events) {
            payloads[e.type].parse(e.data);
            if (Buffer.byteLength(JSON.stringify(e.data)) > 16384) throw Error();
            if (e.seq > state.events.length + 1) return gap();
            if (e.seq === state.events.length + 1) state.events.push(e);
          }
          return send({ acked: state.events.length, status: "running" });
        }
        case "release": {
          const { reason } = leased.extend({ reason: workWait, usage }).parse(body);
          state.returned.push(reason);
          state.held = false;
          state.status = "queued";
          return send({ status: "queued" });
        }
        case "complete": {
          const result = completion.parse(body);
          if (result.headSha && !result.branch) throw Error();
          if (result.lastSeq !== state.events.length) return gap();
          state.completions.push(result);
          state.held = false;
          state.status = result.outcome;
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
  return Object.assign(state, {
    url: "http://127.0.0.1:" + addr.port,
    close: () => (http.closeAllConnections(), http.close()),
  });
}
