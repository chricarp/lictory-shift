import { fieldProblem } from "@lictory/shift-contracts/automation";
import type { ApiErrorKind, ProtocolErrorKind } from "@lictory/shift-contracts";
import { zValidator } from "@hono/zod-validator";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import type { Auth } from "../auth/auth.ts";
import type { Principal } from "../domain/access.ts";
import { logError, ShiftError, type Hub } from "../domain/core.ts";
import { ProtocolError, type NodeRow } from "../domain/leases.ts";

export type Env = { Variables: { hub: Hub; auth: Auth; principal: Principal; node: NodeRow } };
export const router = () => new Hono<Env>();

export const statuses: Record<ApiErrorKind | ProtocolErrorKind, ContentfulStatusCode> = {
  unauthenticated: 401,
  unauthorized: 401,
  forbidden: 403,
  second_factor: 403,
  not_found: 404,
  invalid: 400,
  conflict: 409,
  nothing_to_do: 409,
  lease_lost: 409,
  sequence_gap: 409,
  rate_limited: 429,
  unavailable: 503,
};

export function failed(error: Error, c: Context) {
  if (error instanceof ShiftError || error instanceof ProtocolError)
    return c.json(
      {
        error: {
          kind: error.kind,
          message: error.message,
          ...(error instanceof ProtocolError && error.detail),
        },
      },
      statuses[error.kind],
    );
  if (error instanceof z.ZodError)
    return c.json({ error: { kind: "invalid" as const, message: issueText(error) } }, 400);
  logError(error, { method: c.req.method, path: c.req.path });
  return c.json(
    {
      error: {
        kind: "unavailable" as const,
        message: "Something went wrong on the server. Try again; the hub's log has the details.",
      },
    },
    500,
  );
}
const issueText = (error: Pick<z.core.$ZodError, "issues">) =>
  error.issues
    .slice(0, 3)
    .map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message))
    .join(" ");

const refuse = (result: { success: true } | { success: false; error: z.core.$ZodError }) => {
  if (!result.success) throw new ShiftError("invalid", issueText(result.error));
};
export const inputs = new WeakMap<object, { target: "json" | "query"; schema: z.ZodType }>();

function validate<T extends "json" | "query", S extends z.ZodType>(target: T, schema: S) {
  const validator = zValidator(target, schema, async (result, c) => {
    refuse(result);
    if (result.success && c.req.path.startsWith("/api/v1/")) {
      const problem = fieldProblem(
        target === "json" ? await c.req.json() : c.req.query(),
        result.data,
      );
      if (problem) throw new ShiftError("invalid", problem);
    }
  });
  inputs.set(validator, { target, schema });
  return validator;
}
export const body = <S extends z.ZodType>(schema: S) => validate("json", schema);
export const query = <S extends z.ZodType>(schema: S) => validate("query", schema);
export const done = { ok: true as const };
