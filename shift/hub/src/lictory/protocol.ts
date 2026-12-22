import { gitCredentialResponse } from "@lictory/shift-contracts/node-protocol";
import { lookup } from "node:dns";
import { Agent, fetch } from "undici";
import { z } from "zod";
import { addressProblem, urlProblem } from "../gateway/upstream.ts";

// Verify the actual address at connect time, including after DNS changes.
// Do not use a transport that automatically retries non-idempotent claims.
const dispatcher = new Agent({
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

// The subset consumed from packages/core/src/factory/protocol.ts on the v1 server.
// Strip the MCP token, model proxy and other fields that never belong on a node.
export const registered = z.object({
  runnerId: z.string().min(1),
  organizationId: z.string().min(1),
  organizationName: z.string().max(200).optional(),
  name: z.string(),
  personal: z.boolean(),
  credential: z.string().regex(/^lcr_\S+$/),
});
const features = z
  .object({
    harnesses: z.array(z.string().max(80)).max(128),
    headSha: z.boolean(),
    jobUrl: z.boolean(),
    requestClosed: z.boolean(),
    completionReceipt: z.boolean(),
  })
  .partial();
export type Features = z.infer<typeof features>;
export const beat = z.object({
  capabilities: features.optional(),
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
const repository = z.object({
  url: z.string().nullable(),
  baseBranch: z.string().nullable(),
  branch: z.string(),
});
export const assignment = z.object({
  sessionId: z.string().regex(/^[\w-]{1,160}$/),
  leaseToken: z.string().min(1).max(200),
  leaseExpiresAt: z.iso.datetime(),
  attempt: z.int().positive(),
  organizationId: z.string(),
  title: z.string(),
  prompt: z.string(),
  inputCursor: z.int().nonnegative(),
  agent: z.object({
    name: z.string(),
    harness: z.string(),
    model: z.string().nullable(),
    instructions: z.string(),
  }),
  repository: repository.nullable(),
  sessionUrl: z.string().optional(),
  workItem: z.object({ key: z.string() }).nullable(),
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

export const api = "/api/runner/v1";
export async function post<T>(
  url: string,
  credential: string | null,
  path: string,
  data: unknown,
  schema: z.ZodType<T>,
): Promise<T> {
  try {
    if (urlProblem(url, false)) throw new RunnerError("invalid");
    const response = await fetch(url + api + path, {
      dispatcher,
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(credential && { authorization: "Bearer " + credential }),
      },
      body: JSON.stringify(data),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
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
