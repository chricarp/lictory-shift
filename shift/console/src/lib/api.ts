import type { ApiErrorKind } from "@lictory/shift-contracts";
import type { Api } from "@lictory/shift-hub/app";
import { hc } from "hono/client";
import { createStore, storage } from "./store.ts";

/** A refused or failed request, with a message a person can act on. */
export class Failure extends Error {
  readonly kind: ApiErrorKind | "offline";
  constructor(kind: Failure["kind"], message: string) {
    super(message);
    this.kind = kind;
  }
}
export const messageOf = (error: unknown) =>
  error instanceof Failure ? error.message : "Something went wrong in this page. Reload it.";

/** Which organization requests are about. Null: the first one the person joined. */
export const organization = createStore(storage.read<string | null>("organization", null));
organization.subscribe(() => storage.write("organization", organization.get()));

/** Set by the app: a session that ended anywhere brings back the sign-in page. */
export const onSignedOut = { run: () => {} };

async function failureOf(response: Response): Promise<Failure> {
  const body = (await response.json().catch(() => null)) as {
    error?: { kind?: ApiErrorKind; message?: string };
  } | null;
  if (body?.error?.kind && body.error.message)
    return new Failure(body.error.kind, body.error.message);
  return new Failure(
    "unavailable",
    `The hub answered with an error (${response.status}). Try again.`,
  );
}

export async function send(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  const organizationId = organization.get();
  if (organizationId && !headers.has("x-shift-organization"))
    headers.set("x-shift-organization", organizationId);
  let response: Response;
  try {
    response = await fetch(input, { ...init, headers });
  } catch (error) {
    if (init?.signal?.aborted) throw error;
    throw new Failure("offline", "The hub cannot be reached. Check your connection and try again.");
  }
  if (response.ok) return response;
  const failure = await failureOf(response);
  if (failure.kind === "unauthenticated") onSignedOut.run();
  throw failure;
}

export const api = hc<Api>(globalThis.location?.origin ?? "http://localhost", { fetch: send }).api
  .v1;
/** The body of a typed response. `send` already threw for anything but a success. */
export const read = async <T>(response: Promise<{ json(): Promise<T> }>): Promise<T> =>
  (await response).json();
