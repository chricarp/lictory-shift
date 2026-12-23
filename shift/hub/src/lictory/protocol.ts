import { gitCredentialResponse } from "@lictory/shift-contracts/node-protocol";
import { lookup } from "node:dns";
import { Agent, fetch, type RequestInit, type Response } from "undici";
import { z } from "zod";
import { addressProblem, urlProblem } from "../gateway/upstream.ts";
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

export class RunnerError extends Error {
  kind: "revoked" | "lease_lost" | "sequence_gap" | "unavailable" | "invalid";
  acked?: number;
  constructor(kind: RunnerError["kind"], acked?: number) {
    super(kind);
    this.kind = kind;
    this.acked = acked;
  }
}

const api = "/api/runner/v1";
/** A request to a Lictory server: never to a machine's own services, and never redirected. */
export async function reach(address: string, init: RequestInit): Promise<Response> {
  if (urlProblem(address, false)) throw new RunnerError("invalid");
  const url = new URL(address);
  const proxy = proxyOf(url);
  if (proxy && (await addressesOf(url)).some((a) => addressProblem(a, false)))
    throw new RunnerError("invalid");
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
    if (response.status === 401) throw new RunnerError("revoked");
    if (response.status === 204 && path === "/claim") return schema.parse(null);
    const reader = response.body?.getReader();
    if (!reader) throw new RunnerError("unavailable");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 8 * 1024 * 1024) {
        await reader.cancel();
        throw new RunnerError("invalid");
      }
      chunks.push(value);
    }
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString());
    if (response.ok) return schema.parse(body);
    const error = problem.safeParse(body).data?.error;
    if (error?.kind === "lease_lost" || error?.kind === "revoked")
      throw new RunnerError(error.kind);
    if (error?.kind === "sequence_gap" && error.acked !== undefined)
      throw new RunnerError("sequence_gap", error.acked);
    if (response.status >= 500 || response.status === 429) throw new RunnerError("unavailable");
    throw new RunnerError("invalid");
  } catch (error) {
    // Even validation errors can include portions of a credential or a prompt.
    throw error instanceof RunnerError ? error : new RunnerError("unavailable");
  }
}
