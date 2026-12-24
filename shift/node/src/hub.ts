import { setTimeout as sleep } from "node:timers/promises";
import {
  claimResponse,
  endedResponse,
  enrollResponse,
  eventsResponse,
  gitCredentialResponse,
  heartbeatResponse,
  inputsResponse,
  MAX_SESSION,
  NODE_API,
  plansResponse,
  protocolErrors,
  secretsResponse,
  type claimRequest,
  type diffRequest,
  type enrollRequest,
  type eventsRequest,
  type finishRequest,
  type gitCredentialRequest,
  type heartbeatRequest,
  type inputsRequest,
  type ProtocolErrorKind,
  type releaseRequest,
  type sessionRequest,
  type startRequest,
  type workRequest,
} from "@lictory/shift-contracts/node-protocol";
import { z } from "zod";

export class HubError extends Error {
  readonly kind: ProtocolErrorKind;
  /** With `sequence_gap`: the last event the hub has. */
  readonly acked: number | null;
  constructor(kind: ProtocolErrorKind, message: string, acked: number | null = null) {
    super(message);
    this.kind = kind;
    this.acked = acked;
  }
}
export const isHubError = (error: unknown, ...kinds: ProtocolErrorKind[]): error is HubError =>
  error instanceof HubError && (!kinds.length || kinds.includes(error.kind));

const failure = z.object({
  error: z.object({
    kind: z.enum(protocolErrors),
    message: z.string(),
    acked: z.number().optional(),
  }),
});
const anything = z.unknown();

/** Half a minute, and what these bytes take on a line of 2 Mbit/s. */
const sessionMs = (bytes: number) => 30_000 + Math.ceil(bytes / 250);

type Options = {
  signal?: AbortSignal | undefined;
  /** How long the hub may take to answer one try. */
  timeoutMs?: number;
  /** False: one try. The caller has its own rhythm. */
  retry?: boolean;
};

/** The node's side of `/node/v1`. Every call may be repeated: the hub answers a repeat like the first. */
export class HubClient {
  readonly #base: string;
  readonly #credential: string | null;
  /** The hub did not answer a call that goes on trying. */
  readonly #onAway: () => void;
  constructor(url: string, credential: string | null, onAway: () => void = () => {}) {
    this.#onAway = onAway;
    this.#base = url.replace(/\/+$/, "") + NODE_API;
    this.#credential = credential;
  }

  async #once<T extends z.ZodType>(
    path: string,
    body: unknown,
    answer: T,
    { signal, timeoutMs = 20_000 }: Options,
  ): Promise<z.output<T>> {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(timeoutMs);
    let status: number;
    let text: string;
    try {
      const res = await fetch(this.#base + path, {
        method: "POST",
        headers: {
          "content-type": Buffer.isBuffer(body) ? "application/octet-stream" : "application/json",
          ...(this.#credential && { authorization: `Bearer ${this.#credential}` }),
        },
        body: Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body),
        // The credential goes to the configured hub and nowhere else.
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      status = res.status;
      if (res.ok && res.headers.get("content-type") === "application/octet-stream") {
        const parsed = answer.safeParse(Buffer.from(await res.arrayBuffer()));
        if (parsed.success) return parsed.data;
      }
      text = await res.text();
    } catch (error) {
      signal?.throwIfAborted();
      const cause = (error as { cause?: { code?: string; message?: string } }).cause;
      throw new HubError(
        "unavailable",
        `The hub did not answer (${cause?.code ?? cause?.message ?? (timeout.aborted ? "timeout" : (error as Error).message)}).`,
      );
    }
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      // A proxy's own error page.
    }
    if (status >= 200 && status < 300) {
      const parsed = answer.safeParse(json);
      if (parsed.success) return parsed.data;
      throw new HubError("invalid", `The hub's answer to ${path} makes no sense. Update the node.`);
    }
    const said = failure.safeParse(json);
    if (said.success) {
      const { kind, message, acked } = said.data.error;
      throw new HubError(kind, message, acked ?? null);
    }
    throw new HubError(
      status >= 500 ? "unavailable" : status === 429 ? "rate_limited" : "invalid",
      `The hub answered ${status}. Check SHIFT_URL.`,
    );
  }

  async #call<T extends z.ZodType>(
    path: string,
    body: unknown,
    answer: T,
    options: Options = {},
  ): Promise<z.output<T>> {
    for (let tries = 0; ; tries++) {
      try {
        return await this.#once(path, body, answer, options);
      } catch (error) {
        if (options.retry === false || !isHubError(error, "unavailable", "rate_limited"))
          throw error;
        if (isHubError(error, "unavailable")) this.#onAway();
        const wait = Math.min(10_000, 250 * 2 ** Math.min(tries, 6));
        await sleep(wait / 2 + Math.random() * (wait / 2), undefined, {
          ...(options.signal && { signal: options.signal }),
        });
      }
    }
  }

  enroll(body: z.input<typeof enrollRequest>) {
    return this.#call("/enroll", body, enrollResponse, { retry: false });
  }
  heartbeat(body: z.input<typeof heartbeatRequest>, options: Options) {
    return this.#call("/heartbeat", body, heartbeatResponse, { ...options, retry: false });
  }
  plans() {
    return this.#call("/plans", {}, plansResponse, { retry: false });
  }
  claim(body: z.input<typeof claimRequest>, signal: AbortSignal) {
    return this.#call("/claim", body, claimResponse, {
      signal,
      retry: false,
      timeoutMs: ((body.wait ?? 25) + 15) * 1000,
    });
  }
  /** The calls of one attempt. They stop, whatever they wait for, when `signal` aborts. */
  attempt(attemptId: string, leaseToken: string, signal: AbortSignal) {
    const path = `/attempts/${encodeURIComponent(attemptId)}`;
    const post = <T extends z.ZodType>(
      step: string,
      body: object,
      answer: T,
      options: Options = {},
    ) => this.#call(`${path}/${step}`, { leaseToken, ...body }, answer, { signal, ...options });
    // The next checkpoint can replace these. Retrying them must not hold up the work itself.
    const optional = { signal, timeoutMs: 30_000, retry: false };
    type Without<T extends z.ZodType> = Omit<z.input<T>, "leaseToken">;
    return {
      start: (body: Without<typeof startRequest>) => post("start", body, anything),
      gitCredential: (purpose: z.input<typeof gitCredentialRequest>["purpose"]) =>
        post("git-credential", { purpose }, gitCredentialResponse),
      events: (body: Without<typeof eventsRequest>) => post("events", body, eventsResponse),
      inputs: (body: Without<typeof inputsRequest>, stop?: AbortSignal) =>
        post("inputs", body, inputsResponse, {
          timeoutMs: ((body.wait ?? 25) + 15) * 1000,
          ...(stop && { signal: AbortSignal.any([signal, stop]) }),
        }),
      diff: (body: Without<typeof diffRequest>) => post("diff", body, anything, optional),
      /** Has the hub keep a git bundle the code host did not take. */
      keepWork: (about: Without<typeof workRequest>, bundle: Buffer) =>
        this.#call(
          `${path}/work`,
          Buffer.concat([Buffer.from(`${JSON.stringify({ leaseToken, ...about })}\n`), bundle]),
          anything,
          { signal, timeoutMs: 10 * 60_000 },
        ),
      keptWork: () => post("work/read", {}, z.instanceof(Buffer), { timeoutMs: 10 * 60_000 }),
      /** The secrets its agent could have in its work, for a node that no longer knows them. */
      secrets: async () => (await post("secrets", {}, secretsResponse)).secrets,
      file: (id: string) =>
        post("files/read", { id }, z.instanceof(Buffer), { timeoutMs: 5 * 60_000 }),
      /** Has the hub keep a file the agent hands over. */
      keepFile: (name: string, content: Buffer) =>
        this.#call(
          `${path}/files`,
          Buffer.concat([Buffer.from(`${JSON.stringify({ leaseToken, name })}\n`), content]),
          anything,
          { signal, timeoutMs: 5 * 60_000 },
        ),
      ended: async (jobs: string[]) =>
        (await post("ended", { jobs: jobs.slice(0, 1000) }, endedResponse, optional)).ended,
      /** Has the hub keep the agents' conversations for a later attempt, unless `stop` aborts. */
      keepSession: (about: Without<typeof sessionRequest>, archive: Buffer, stop: AbortSignal) =>
        this.#call(
          `${path}/session`,
          Buffer.concat([Buffer.from(`${JSON.stringify({ leaseToken, ...about })}\n`), archive]),
          anything,
          {
            signal: AbortSignal.any([signal, stop]),
            timeoutMs: sessionMs(archive.length),
            retry: false,
          },
        ),
      keptSession: () => {
        const timeoutMs = sessionMs(MAX_SESSION);
        return post("session/read", {}, z.instanceof(Buffer), {
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
          timeoutMs,
        });
      },
      finish: (body: Without<typeof finishRequest>) => post("finish", body, anything),
      release: (body: Without<typeof releaseRequest>, options: Options = {}) =>
        post("release", body, anything, options),
    };
  }
}
export type AttemptHub = ReturnType<HubClient["attempt"]>;
