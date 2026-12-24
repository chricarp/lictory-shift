import { providerFailure } from "../worker/health.ts";
import type { IncomingMessage } from "node:http";
import type { ModelWire } from "@lictory/shift-contracts";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { type Estimate, releaseHold, reserve } from "../domain/budgets.ts";
import { credentialRefused } from "../domain/checks.ts";
import { callFailed, callWorked, type Failure } from "../domain/breaker.ts";
import { logError, newId, ShiftError, type Hub } from "../domain/core.ts";
import { GATEWAY_KEY } from "../domain/model-access.ts";
import { router, type Env } from "../routes/kit.ts";
import { AttemptEnded, callsOf, gatewayTimes, grantOf, type Grant } from "./calls.ts";
import { costOf, Meter, mostOf } from "./meter.ts";
import {
  endpointOf,
  redactStream,
  type Path,
  targetFor,
  wirePaths,
  withoutSecret,
} from "./providers.ts";
import { readRequest, type ModelRequest } from "./request.ts";
import { RequestProblem } from "./scan.ts";
import { decoded, readSmall, send, UpstreamError } from "./upstream.ts";

// What engines call for their models, authenticated by the attempt's own key. A request goes on as the
// coding tool wrote it and the answer comes back as the provider sent it: the gateway changes the key,
// checks the model, and reads the usage as it passes.

const MAX_BODY = 32 * 1024 * 1024;
const MAX_CALLS = 64;

/** One shape both the Anthropic and the OpenAI clients read. */
class GatewayError extends Error {
  readonly status: ContentfulStatusCode;
  readonly type: string;
  readonly headers: Record<string, string>;
  constructor(
    status: ContentfulStatusCode,
    type: string,
    message: string,
    headers: Record<string, string> = { "x-should-retry": "false" },
  ) {
    super(message);
    this.status = status;
    this.type = type;
    this.headers = headers;
  }
}
const ended = () => new GatewayError(401, "authentication_error", new AttemptEnded().message);
function asGatewayError(error: Error, connection?: string): GatewayError {
  if (error instanceof GatewayError) return error;
  if (error instanceof AttemptEnded) return ended();
  if (error instanceof RequestProblem)
    return error.kind === "model"
      ? new GatewayError(404, "not_found_error", error.message)
      : new GatewayError(400, "invalid_request_error", error.message);
  if (error instanceof UpstreamError || error instanceof ShiftError)
    return new GatewayError(
      502,
      "api_error",
      `${connection ?? "The model provider"} did not answer. ${error.message}`,
      {},
    );
  logError(error, { path: "/gateway" });
  return new GatewayError(
    500,
    "api_error",
    "The model gateway failed. Its log has the details.",
    {},
  );
}

const authenticate = async (c: Context<Env>): Promise<Grant> => {
  const key =
    c.req.header("authorization")?.match(/^Bearer (\S+)$/i)?.[1] ?? c.req.header("x-api-key") ?? "";
  const grant = key.startsWith(`${GATEWAY_KEY}_`) ? await grantOf(c.var.hub, key) : null;
  if (!grant) throw ended();
  return grant;
};

async function readBody(c: Context<Env>): Promise<Buffer> {
  const tooLarge = () =>
    new GatewayError(413, "request_too_large", "The request is larger than 32 MB.");
  if (Number(c.req.header("content-length")) > MAX_BODY) throw tooLarge();
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of c.req.raw.body ?? []) {
    size += part.byteLength;
    if (size > MAX_BODY) throw tooLarge();
    parts.push(part);
  }
  return Buffer.concat(parts, size);
}

function requestHeaders(c: Context<Env>): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  c.req.raw.headers.forEach((value, name) => {
    if (
      name === "accept" ||
      name === "openai-beta" ||
      name === "anthropic-version" ||
      name === "anthropic-beta"
    )
      headers[name] = value;
  });
  return headers;
}
const passes =
  /^(content-type|content-encoding|retry-after|retry-after-ms|x-should-retry|request-id|x-request-id|anthropic-ratelimit-.+|x-ratelimit-.+)$/;
const responseHeaders = (
  response: IncomingMessage,
  secret: string | null,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(response.headers).flatMap(([name, value]) =>
      passes.test(name) && value !== undefined && !(secret && String(value).includes(secret))
        ? [[name, String(value)]]
        : [],
    ),
  );

/** Endpoints that refused `stream_options`, by connection, address and time of refusal. */
const withoutUsage = new Map<string, number>();
const usageKey = ({ id, baseUrl }: Grant["connection"]) => `${id} ${baseUrl}`;
const asksForUsage = (connection: Grant["connection"]) =>
  Date.now() - (withoutUsage.get(usageKey(connection)) ?? 0) > 3_600_000;

/** Remembered for when the agent gives up over it. Failing to write that down must not fail the call. */
const noteFailure = (hub: Hub, grant: Grant, failure: Failure): Promise<void> =>
  callFailed(hub, grant, failure).catch((error) => logError(error, { task: "breaker" }));

/** What a refusal says about the provider. Null: it is about this request, and the agent's to fix. */
function failureOf(refused: Refused, name: string): Failure | null {
  const { status, headers, body } = refused;
  if (status === 429) {
    const ms =
      Number(headers["retry-after-ms"]) ||
      Number(headers["retry-after"]) * 1000 ||
      Date.parse(headers["retry-after"] ?? "") - Date.now();
    return {
      cause: "rate_limit",
      text: `${name} limits how much it is used.`,
      ...(ms > 0 && { until: new Date(Date.now() + Math.min(ms, 86_400_000)) }),
    };
  }
  if (status === 401)
    return {
      cause: "provider",
      text: `${name} refuses its credential. An administrator has to replace it.`,
      sure: true,
    };
  // Vendors also say this with 400.
  if (status === 402 || /credit balance|insufficient_quota|billing/i.test(body.slice(0, 2000)))
    return { cause: "provider", text: `The account of ${name} has no credit left.`, sure: true };
  if (status >= 500 || status === 408 || status === 403)
    return { cause: "provider", text: `${name} is not answering (${status}).` };
  return null;
}

/** Waits its turn when the budget has room that calls in flight may still use. */
async function holdBudget(
  hub: Hub,
  grant: Grant,
  id: string,
  most: Estimate,
  request: ModelRequest,
  signal: AbortSignal,
): Promise<boolean> {
  const until = Date.now() + gatewayTimes.waitMs;
  const { jobId, attemptId, connection } = grant;
  const empty = new Meter(
    connection.wires[0]!,
    false,
    request.body.length,
    request.premium !== null,
  ).read();
  const estimate = {
    jobId,
    attemptId,
    model: request.model,
    inputTokens: empty.parts[0]!.input,
    costMicroUsd: costOf(empty, request.model, connection),
  };
  for (let pause = 250; ; pause = Math.min(2000, pause * 1.5)) {
    signal.throwIfAborted();
    const { organizationId, projectId } = grant;
    const answer = await reserve(hub, { id, organizationId, projectId, estimate }, most);
    if ("held" in answer) return answer.held;
    // Neither client retries a 402, and both show its message.
    if ("refused" in answer) {
      // Without a time it is the price that is missing, and a person has to set it.
      if (answer.until)
        await noteFailure(hub, grant, {
          cause: "budget",
          text: answer.refused,
          until: answer.until,
        });
      throw new GatewayError(402, "billing_error", answer.refused);
    }
    if (Date.now() >= until)
      throw new GatewayError(
        429,
        "rate_limit_error",
        "The budget is nearly spent and other calls are using what is left. Try again in a moment.",
        { "retry-after": "30" },
      );
    await new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", wake);
        resolve();
      };
      const timer = setTimeout(wake, pause);
      signal.addEventListener("abort", wake);
    });
  }
}

async function forward(c: Context<Env>, wire: ModelWire, path: Path): Promise<Response> {
  const { hub } = c.var;
  const calls = callsOf(hub);
  const grant = await authenticate(c);
  const { connection } = grant;
  if (!connection.wires.includes(wire))
    throw new GatewayError(
      404,
      "not_found_error",
      `${connection.name} does not speak this protocol. Choose another connection for this agent.`,
    );
  // An agent has a handful of calls open. This many is a runaway, and each holds its request in memory.
  if (calls.count(grant.attemptId) >= MAX_CALLS)
    throw new GatewayError(429, "rate_limit_error", "This job has too many model calls open.", {
      "retry-after": "5",
    });
  const encoding = c.req.header("content-encoding");
  if (encoding && encoding !== "identity")
    throw new GatewayError(415, "invalid_request_error", "Send the request body uncompressed.");

  const call = calls.begin(grant);
  const signal = AbortSignal.any([c.req.raw.signal, call.end.signal]);
  const metered = path !== "count_tokens";
  const id = newId("call");
  let request: ModelRequest;
  let meter: Meter | null = null;
  let settled = false;
  let recorded: Promise<void> | undefined;
  const recordUsage = () =>
    (recorded ??= calls.settle({ id, grant, model: request.model, atMost }, meter!.read()));
  /** Ends the call once, however it ended, with what is known of its use. */
  const finish = async (record: boolean) => {
    if (settled) return;
    settled = true;
    call.close();
    if (record && metered) {
      meter ??= new Meter(wire, false, request.body.length, request.premium !== null);
      await recordUsage();
    } else if (call.holdId) await releaseHold(hub.db, id).catch(() => {}); // It runs out by itself.
  };
  // Measure only time waiting on the provider, never budget waits or client backpressure.
  let waiting = Infinity;
  let timedOut = false;
  const silent = () => timedOut || (signal.aborted && performance.now() - waiting >= 90_000);
  const unavailable = () => ({
    cause: "provider" as const,
    text: `${connection.name} is not answering.`,
    sure: true,
  });
  let told: Promise<void> | undefined;
  /** Says once how the provider did, for the jobs that need it. */
  const judge = (failed: boolean) =>
    (told ??= !metered
      ? Promise.resolve()
      : failed
        ? noteFailure(
            hub,
            grant,
            silent()
              ? unavailable()
              : {
                  cause: "provider",
                  text: `${connection.name} stopped in the middle of an answer.`,
                },
          )
        : callWorked(hub, grant).catch((error) => logError(error, { task: "breaker" })));
  let atMost = 0;
  let response: IncomingMessage;
  let secret: string | null;
  try {
    const sentBody = await readBody(c);
    request = readRequest(
      sentBody,
      wire,
      grant.models,
      asksForUsage(connection),
      grant.hostsLimited,
    );
    // Uploads can outlive a lease. Recheck it and the budget alongside the credential read.
    const [current, endpoint] = await Promise.all([authenticate(c), endpointOf(hub, connection)]);
    if (current.connection.secretId !== connection.secretId) throw ended();
    if (metered) {
      const { tokens, microUsd } = mostOf({ ...request, bytes: request.body.length }, connection);
      atMost = microUsd ?? 0;
      const unknown =
        microUsd === null
          ? `The price of ${request.model} is unknown. Set it on ${connection.name}.`
          : request.premium &&
            `The price of the ${request.premium} tier is unknown. Turn it off in the agent.`;
      if (
        await holdBudget(
          hub,
          grant,
          id,
          unknown ? { tokens, unknown } : { tokens, microUsd: atMost },
          request,
          signal,
        )
      )
        call.holdId = id;
    }
    const target = await targetFor(endpoint, path);
    // Vertex sends a short-lived access token, not the stored service-account JSON.
    secret = target.headers.authorization?.slice("Bearer ".length) ?? endpoint.secret;
    const post = async (body: Buffer, retry = false) => {
      // A budget wait, token exchange or previous response can outlive a lease.
      if (retry || call.holdId || endpoint.provider === "vertex") {
        const latest = await authenticate(c);
        if (latest.connection.secretId !== connection.secretId) throw ended();
      }
      waiting = performance.now();
      return send(target, { method: "POST", body, headers: requestHeaders(c) }, signal, () => {
        timedOut = true;
      });
    };
    response = await post(request.body);
    if (response.statusCode! >= 300) {
      let refused = await refusedBy(response, secret, connection.name);
      if (
        request.usageAsked &&
        [400, 422].includes(response.statusCode!) &&
        /stream_options|include_usage/.test(refused.body)
      ) {
        // This server does not know the question. Its streams are estimated from now on.
        withoutUsage.set(usageKey(connection), Date.now());
        request = readRequest(sentBody, wire, grant.models, false, grant.hostsLimited);
        response = await post(request.body, true);
        if (response.statusCode! >= 300)
          refused = await refusedBy(response, secret, connection.name);
      }
      if (response.statusCode! >= 300) {
        await finish(false);
        const failure = metered && failureOf(refused, connection.name);
        if (failure) await noteFailure(hub, grant, failure);
        if (response.statusCode === 401) await credentialRefused(hub, connection);
        providerFailure(hub, connection.id, refused.status);
        return c.body(refused.body, refused.status, refused.headers);
      }
    }
  } catch (error) {
    // A provider that had the whole request may have worked on it.
    await finish(error instanceof UpstreamError && error.sent);
    if (call.end.signal.aborted) throw ended();
    if (c.req.raw.signal.aborted && !silent())
      throw new GatewayError(408, "timeout_error", "Nobody is waiting.");
    if (error instanceof UpstreamError || error instanceof ShiftError)
      await noteFailure(hub, grant, { ...unavailable(), sure: silent() });
    if (error instanceof UpstreamError) providerFailure(hub, connection.id, 502);
    if (error instanceof RequestProblem && !["invalid", "model"].includes(error.kind))
      await calls.refused(grant, error.kind, error.message);
    throw asGatewayError(error as Error, connection.name);
  }

  const source = decoded(response);
  const redact = redactStream(secret);
  const headers = responseHeaders(response, secret);
  const stream = (headers["content-type"] ?? "").startsWith("text/event-stream");
  if (stream) Object.assign(headers, { "cache-control": "no-cache", "x-accel-buffering": "no" });
  meter = new Meter(wire, stream, request.body.length, request.premium !== null);
  const chunks = source[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  let controller: ReadableStreamDefaultController<Uint8Array>;
  // Also when nobody reads: a stalled client must not keep a dead attempt's call open.
  const stop = () => {
    if (!call.end.signal.aborted && silent()) void judge(true);
    source.destroy();
    void finish(true);
    controller.error(signal.reason);
  };
  signal.addEventListener("abort", stop, { once: true });
  const body = new ReadableStream<Uint8Array>(
    {
      start: (own) => void (controller = own),
      // Read only when the client takes more, so a slow one slows the provider down.
      async pull() {
        try {
          waiting = performance.now();
          const { done, value } = await chunks.next();
          waiting = Infinity;
          if (settled) return;
          if (!done) {
            if (!recorded && metered) {
              meter!.push(value);
              // A client can act on the terminal event without ever reading EOF.
              if (
                meter!.terminal ||
                (source === response && response.complete && !response.readableLength)
              ) {
                await recordUsage();
                await judge(meter!.broken);
              }
            }
            if (!settled) controller.enqueue(redact(value));
            return;
          }
          signal.removeEventListener("abort", stop);
          // Written down before the answer ends, so the next call finds it counted.
          await finish(true);
          await judge(meter!.broken);
          const tail = redact();
          if (tail.length) controller.enqueue(tail);
          controller.close();
        } catch (error) {
          signal.removeEventListener("abort", stop);
          await finish(true);
          if (!signal.aborted) {
            await judge(true);
            providerFailure(hub, connection.id, 502);
          }
          // Cut off, not closed: a coding tool takes a clean end for a complete answer.
          controller.error(error);
        }
      },
      async cancel() {
        signal.removeEventListener("abort", stop);
        source.destroy();
        await finish(true);
      },
    },
    { highWaterMark: 0 },
  );
  if (signal.aborted) stop();
  return c.body(body, response.statusCode as ContentfulStatusCode, headers);
}

type Refused = { status: ContentfulStatusCode; body: string; headers: Record<string, string> };
/** What the provider said, as it said it: coding tools recognize its wording and try again without what it refused. */
async function refusedBy(
  response: IncomingMessage,
  secret: string | null,
  connection: string,
): Promise<Refused> {
  const status = response.statusCode!;
  let text = (await readSmall(response, 1_000_000)).toString("utf8");
  if (secret && text.includes("\\")) {
    try {
      text = JSON.stringify(JSON.parse(text));
    } catch {
      // An incomplete JSON error may still quote the credential.
      text = "";
    }
    text = withoutSecret(text, JSON.stringify(secret).slice(1, -1));
  }
  text = withoutSecret(text, secret);
  const own = (error: GatewayError): Refused => ({
    status: error.status,
    body: JSON.stringify(errorBody(error)),
    headers: { "content-type": "application/json", ...error.headers },
  });
  if (status < 400)
    return own(
      new GatewayError(
        502,
        "api_error",
        `${connection} redirects to another address. An administrator has to enter that one.`,
      ),
    );
  // Providers quote parts of the key here, and it is not the agent's to fix.
  if (status === 401)
    return own(
      new GatewayError(
        401,
        "authentication_error",
        `The provider refused the credential of ${connection}. An administrator has to replace it.`,
      ),
    );
  return {
    status: status as ContentfulStatusCode,
    body: text,
    headers: responseHeaders(response, secret),
  };
}
const errorBody = ({ type, message }: GatewayError) => ({
  type: "error",
  error: { type, message, code: type, param: null },
});

export const gatewayRoutes = router()
  .basePath("/gateway")
  .post("/v1/messages", (c) => forward(c, "anthropic-messages", wirePaths["anthropic-messages"]))
  .post("/v1/messages/count_tokens", (c) => forward(c, "anthropic-messages", "count_tokens"))
  .post("/v1/responses", (c) => forward(c, "openai-responses", wirePaths["openai-responses"]))
  .post("/v1/chat/completions", (c) => forward(c, "openai-chat", wirePaths["openai-chat"]))
  .get("/v1/models", async (c) => {
    const { models, connection } = await authenticate(c);
    const at = connection.createdAt;
    // Read by clients of either family.
    const data = models.map((id) => {
      const known = connection.models.find((m) => m.id === id);
      return {
        id,
        type: "model",
        object: "model",
        display_name: known?.label ?? id,
        created_at: at.toISOString(),
        created: Math.floor(at.getTime() / 1000),
        owned_by: connection.provider,
      };
    });
    return c.json({
      object: "list",
      data,
      has_more: false,
      first_id: data[0]?.id ?? null,
      last_id: data.at(-1)?.id ?? null,
    });
  })
  .all("/*", () => {
    throw new GatewayError(
      404,
      "not_found_error",
      "The model gateway has nothing at this address.",
    );
  });
gatewayRoutes.onError((error, c) => {
  const known = asGatewayError(error);
  return c.json(errorBody(known), known.status, known.headers);
});
