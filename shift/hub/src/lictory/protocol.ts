import { gitCredentialResponse } from "@lictory/shift-contracts/node-protocol";
import { lookup } from "node:dns";
import { Agent, fetch, type RequestInit, type Response } from "undici";
import { z } from "zod";
import { addressProblem, urlProblem } from "../gateway/upstream.ts";
import { rootCause } from "../domain/core.ts";
import { addressesOf, proxyAgent, proxyOf } from "../outbound.ts";

// Verify the actual address at connect time, including after DNS changes.
// Do not use a transport that automatically retries non-idempotent claims.
const direct = new Agent({
  connect: {
    autoSelectFamily: false,
    lookup(name, _, callback) {
      lookup(name, (error, address, family) => {
        if (error || addressProblem(address, false))
          callback(error ?? new Error("Invalid address"), "", 0);
        else callback(null, address, family);
      });
    },
  },
});

// What Shift reads of packages/core/src/factory/protocol.ts on the server.
export const registered = z.object({
  runnerId: z.string().min(1),
  organizationId: z.string().min(1),
  organizationName: z.string().max(200),
  name: z.string(),
  credential: z.string().regex(/^lcr_\S+$/),
});
/** Whose token it is, and what is linked there, before the token is spent. */
export const registration = z.object({
  organizationId: z.string().min(1),
  organizationName: z.string().max(200),
  personal: z.boolean(),
  repositories: z.array(z.object({ url: z.string(), baseBranch: z.string().nullable() })),
});
export const beat = z.object({
  serverTime: z.iso.datetime(),
  requestsPerSecond: z.int().min(20).max(80).default(20),
  leases: z.array(
    z.object({
      sessionId: z.string(),
      held: z.boolean(),
      status: z.string().nullable(),
      leaseExpiresAt: z.iso.datetime().nullable(),
    }),
  ),
});
/** Why work cannot start now, and until when. Lictory shows it on the queued session. */
export type WorkWait = { text: string; until: string | null };
const repository = z.object({
  url: z.string().nullable(),
  baseBranch: z.string().nullable(),
  branch: z.string(),
});
export const assignment = z.object({
  sessionId: z.string().regex(/^[\w-]{1,160}$/),
  leaseToken: z.string().min(1).max(200),
  leaseExpiresAt: z.iso.datetime(),
  organizationId: z.string(),
  title: z.string(),
  prompt: z.string(),
  /** How an agent works in one of Lictory's sessions: its own instructions, and the agent's. */
  guidance: z.string(),
  readOnly: z.boolean().default(false),
  inputCursor: z.int().nonnegative(),
  /** The agent here that Lictory's points at, by its id. */
  agent: z.object({ name: z.string(), fleetAgentId: z.string().nullish() }),
  /** Who asked in Lictory: to be read, never to allow anything. */
  requestedBy: z.object({ id: z.string().max(160), name: z.string().max(200) }).nullish(),
  /** For Lictory's MCP tools. It stays on the hub. */
  lictory: z.object({ token: z.string().min(1) }),
  repository: repository.nullable(),
  sessionUrl: z.string().optional(),
  workItem: z.object({ key: z.string(), title: z.string() }).nullable(),
});
export type Assignment = z.output<typeof assignment>;
export const workspace = z.object({
  repository: repository.extend({ url: z.string(), auth: gitCredentialResponse }).nullable(),
});
export type Repository = NonNullable<z.output<typeof workspace>["repository"]>;
export const started = z.object({ status: z.string() });
export const acknowledged = started.extend({ acked: z.int().nonnegative() });
export const inbox = started.extend({
  waitingOnAnswer: z.boolean().optional(),
  inputs: z
    .array(
      z.object({
        seq: z.int().positive(),
        kind: z.enum(["message", "interrupt", "cancel", "approval_answer"]),
        data: z.record(z.string(), z.unknown()),
      }),
    )
    .max(100),
});
export const complete = z.object({ status: z.enum(["completed", "failed"]) });
const problem = z.object({
  error: z.object({ kind: z.string().optional(), acked: z.int().nonnegative().optional() }),
});

/** What may go wrong, what it means for the request, and what people read. */
const causes = {
  revoked: ["revoked", "Lictory revoked the runner."],
  lease_lost: ["lease_lost", "Lictory no longer holds this session for Shift."],
  sequence_gap: ["sequence_gap", "Lictory misses events of this session."],
  network: ["unavailable", "Cannot reach Lictory. Check its address and the network."],
  server: ["unavailable", "Lictory, or a proxy in front of it, answers with an error."],
  sign_in: ["unavailable", "Something in front of Lictory asks for a sign-in. Let Shift past it."],
  rate: ["unavailable", "Lictory limits how often Shift may ask."],
  answer: ["unavailable", "Shift cannot read Lictory's answer. Update the older of the two."],
  size: ["invalid", "Lictory, or a proxy in front of it, refuses a message as too large."],
  refused: ["invalid", "Lictory refuses what Shift sends. Update the older of the two."],
  address: ["invalid", "Shift may not call Lictory's address."],
} as const;
type Cause = keyof typeof causes;
/** Where it went wrong. Never Lictory's own words, which may repeat a credential or a prompt. */
type Facts = { path?: string; status?: number; code?: string };

export class RunnerError extends Error {
  kind: (typeof causes)[Cause][0];
  why: Cause;
  facts: Facts;
  acked?: number;
  constructor(why: Cause, facts: Facts = {}, acked?: number) {
    super(causes[why][1]);
    this.kind = causes[why][0];
    this.why = why;
    this.facts = facts;
    this.acked = acked;
  }
}
/** What the log says of a failure, besides its message. */
export const factsOf = (e: unknown) => (e instanceof RunnerError ? { why: e.why, ...e.facts } : {});
const failed = (status: number): Cause =>
  status === 401
    ? "sign_in"
    : status === 413
      ? "size"
      : status === 429
        ? "rate"
        : status >= 500
          ? "server"
          : "refused";
function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const api = "/api/runner/v1";
/** A request to a Lictory server: never to a machine's own services, and never redirected. */
export async function reach(address: string, init: RequestInit): Promise<Response> {
  if (urlProblem(address, false)) throw new RunnerError("address");
  const url = new URL(address);
  const proxy = proxyOf(url);
  if (proxy && (await addressesOf(url)).some((a) => addressProblem(a, false)))
    throw new RunnerError("address");
  const dispatcher = proxy ? proxyAgent.fetch(proxy) : direct;
  return fetch(url, { ...init, dispatcher, redirect: "error" });
}
export async function post<T>(
  url: string,
  credential: string | null,
  path: string,
  data: unknown,
  schema: z.ZodType<T>,
  { ms = 5000, signal }: { ms?: number; signal?: AbortSignal } = {},
): Promise<T> {
  let status: number | undefined;
  try {
    const response = await reach(url + api + path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(credential && { authorization: "Bearer " + credential }),
      },
      body: JSON.stringify(data),
      signal: AbortSignal.any([AbortSignal.timeout(ms), ...(signal ? [signal] : [])]),
    });
    status = response.status;
    if (status === 204 && path === "/claim") return schema.parse(null);
    const reader = response.body?.getReader();
    if (!reader) throw new RunnerError(response.ok ? "answer" : failed(status), { path, status });
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 8 * 1024 * 1024) {
        await reader.cancel();
        throw new RunnerError("answer", { path, status });
      }
      chunks.push(value);
    }
    // A proxy answers with a page of its own.
    const body = parsed(Buffer.concat(chunks).toString());
    if (response.ok) {
      const { success, data } = schema.safeParse(body);
      if (success) return data;
      throw new RunnerError("answer", { path, status });
    }
    const error = problem.safeParse(body).data?.error;
    if (error?.kind === "lease_lost") throw new RunnerError("lease_lost");
    // Only Lictory itself says this. A proxy's own 401 must not end the connection.
    if (error?.kind === "revoked" && status === 401) throw new RunnerError("revoked");
    if (error?.kind === "sequence_gap" && error.acked !== undefined)
      throw new RunnerError("sequence_gap", { path, status }, error.acked);
    throw new RunnerError(failed(status), { path, status });
  } catch (error) {
    if (error instanceof RunnerError) throw error;
    // A validation error can include portions of a credential or a prompt. A code cannot.
    const { code, name } = rootCause(error) as NodeJS.ErrnoException;
    throw new RunnerError("network", { path, code: typeof code === "string" ? code : name });
  }
}
