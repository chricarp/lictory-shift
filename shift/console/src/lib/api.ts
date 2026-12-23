import type { ApiErrorKind } from "@lictory/shift-contracts";
import type { Api } from "@lictory/shift-hub/app";
import { hc } from "hono/client";

/** A refused or failed request, with a message a person can act on. */
export class Failure extends Error {
  readonly kind: ApiErrorKind | "offline";
  /** Nobody knows whether the hub did it. */
  readonly unsure: boolean;
  constructor(kind: Failure["kind"], message: string, unsure = false) {
    super(message);
    this.kind = kind;
    this.unsure = unsure;
  }
}
export const messageOf = (error: unknown) =>
  error instanceof Failure ? error.message : "Something went wrong in this page. Reload it.";

/** Set by the app: a session that ended anywhere brings back the sign-in page. */
export const onSignedOut = { run: () => {} };

async function failureOf(response: Response, act: boolean): Promise<Failure> {
  const body = (await response.json().catch(() => null)) as {
    error?: { kind?: ApiErrorKind; message?: string };
  } | null;
  if (body?.error?.kind && body.error.message)
    return new Failure(body.error.kind, body.error.message);
  // From something in front of the hub, which gives its own reason.
  if (act && response.status >= 500) return unanswered(act);
  return new Failure(
    "unavailable",
    `The hub answered with an error (${response.status}). Try again.`,
  );
}

/** Told when a request got no answer in time: the live stream may be as dead, and does not know yet. */
export const onSilence = { run: () => {} };
const unanswered = (act: boolean) => {
  onSilence.run();
  return new Failure(
    "offline",
    act
      ? "The hub did not answer. It may have happened: look before you do it again."
      : "The hub did not answer. Check your connection and try again.",
    act,
  );
};
/** Long enough for the hub to ask a code host or model itself. */
const ANSWER_MS = 30_000;
const replies = new WeakMap<object, { act: boolean; until: number; late: AbortController }>();
/** On top, for what is sent: a slow upload is not a dead one. */
const BYTES_PER_MS = 20;
const sizeOf = (body: RequestInit["body"]) =>
  typeof body === "string" ? body.length : body instanceof Blob ? body.size : 0;

export async function send(
  input: RequestInfo | URL,
  init: RequestInit = {},
  answerMs = /\/jobs\/[^/]+\/diff(?:\?|$)/.test(String(input)) ? 300_000 : ANSWER_MS,
): Promise<Response> {
  // With a key the hub does it once, however often it is asked.
  const act = (init.method ?? "GET") !== "GET" && !new Headers(init.headers).has("idempotency-key");
  const late = new AbortController();
  const limit = answerMs + sizeOf(init.body) / BYTES_PER_MS;
  const until = Date.now() + limit;
  const timer = setTimeout(() => late.abort(), limit);
  const signal = init.signal ? AbortSignal.any([init.signal, late.signal]) : late.signal;
  try {
    const response = await fetch(input, { ...init, signal });
    if (response.ok) {
      replies.set(response, { act, until, late });
      return response;
    }
    const failure = await failureOf(response, act);
    if (failure.kind === "unauthenticated") onSignedOut.run();
    if (late.signal.aborted) throw unanswered(act);
    throw failure;
  } catch (error) {
    if (init.signal?.aborted || error instanceof Failure) throw error;
    if (late.signal.aborted || act) throw unanswered(act);
    throw new Failure("offline", "The hub cannot be reached. Check your connection and try again.");
  } finally {
    clearTimeout(timer);
  }
}

export const api = hc<Api>(globalThis.location?.origin ?? "http://localhost", {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => send(input, init),
}).api.v1;

/** The body of a typed response. `send` already threw for anything but a success. */
export async function read<T>(response: Promise<{ json(): Promise<T> }>): Promise<T> {
  const answer = await response;
  const reply = replies.get(answer);
  const remaining = reply ? Math.max(0, reply.until - Date.now()) : ANSWER_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      answer.json(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(unanswered(reply?.act ?? false));
          reply?.late.abort();
        }, remaining);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
