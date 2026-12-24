import { existsSync, readFileSync } from "node:fs";
import { MAX_FILE, MAX_START_FILES } from "@lictory/shift-contracts/files";
import { jobDetail, jobEventView, jobView, requestView } from "@lictory/shift-contracts/api";
import {
  projectInput,
  projectPolicy,
  projectCapabilities,
  projectRole,
  scheduleInput,
  tokenScopes,
  agentInput,
  waitView,
} from "@lictory/shift-contracts";
import { triggerInput } from "@lictory/shift-contracts/automation";
import { usageGroups } from "@lictory/shift-contracts/usage";
import { jobDiff } from "@lictory/shift-contracts/work";
import { html } from "hono/html";
import { z } from "zod";
import { principalOf } from "../auth/principal.ts";
import { createToken } from "../auth/tokens.ts";
import { can } from "../domain/access.ts";
import { ShiftError } from "../domain/core.ts";
import { requireSession } from "../domain/organizations.ts";
import { inputs, router } from "./kit.ts";

const id = z.string(),
  time = z.iso.datetime(),
  ok = z.object({ ok: z.literal(true) });
const named = z.object({ id, name: z.string() });
const project = projectInput.extend({
  id,
  visibility: z.enum(["organization", "private"]),
  repository: projectInput.shape.repository.required(),
  policyVersion: z.int(),
  hostProblem: z.string().nullable(),
  managedBy: z.enum(["shift", "lictory"]),
  paused: z.boolean(),
  archived: z.boolean(),
  capabilities: z.array(z.enum(projectCapabilities)),
});
const details = project.extend({
  effectivePolicy: projectPolicy,
  modelConnections: z.array(named),
  members: z.array(named.extend({ role: projectRole })),
});
const schedule = scheduleInput.extend({
  id,
  organizationId: id,
  ownerUserId: id,
  nextRunAt: time.nullable(),
  lastRunAt: time.nullable(),
  lastJobId: id.nullable(),
  problem: z.string().nullable(),
  skipped: z.int(),
  createdAt: time,
});
const token = named.extend({
  userId: id.nullable(),
  scopes: z.array(z.enum(tokenScopes)),
  projectIds: z.array(id).nullable(),
  createdAt: time,
  expiresAt: time.nullable(),
  revokedAt: time.nullable(),
  lastUsedAt: time.nullable(),
});
const agent = agentInput.extend({
  id,
  connection: named.nullable(),
  owner: named.nullable(),
  archived: z.boolean(),
  problem: z.string().nullable(),
  wait: waitView.nullable(),
  steps: z.array(z.enum(["update", "archive", "restore"])),
});
const spent = z.object({
  inputTokens: z.int(),
  cachedInputTokens: z.int(),
  cacheWriteTokens: z.int(),
  outputTokens: z.int(),
  costMicroUsd: z.int().nullable(),
  calls: z.int(),
  unpriced: z.int(),
  estimated: z.int(),
});
const address = z.string().describe("Path from the hub origin, including /api/v1.");
const read = "jobs:read or jobs:write",
  write = "jobs:write",
  manage = "Signed-in project maintainer",
  session = "Signed-in person";
const delivery = "Trigger secret";
const supported: Record<string, [z.ZodType, string, string]> = {
  "GET /projects": [
    z.object({ projects: z.array(project) }),
    read,
    "List visible projects. Use their IDs in requests.",
  ],
  "GET /projects/{id}": [details, read, "Read project rules and effective organization minimums."],
  "POST /projects": [
    details,
    "Signed-in project creator",
    "Create a project and verify its repository.",
  ],
  "PUT /projects/{id}": [
    details,
    manage,
    "Replace project settings. Check hostProblem and effectivePolicy for inactive automation.",
  ],
  "GET /agents": [
    z.object({ agents: z.array(agent) }),
    write,
    "Use projectId to check agent availability for a start.",
  ],
  "GET /jobs": [
    z.object({ jobs: z.array(jobView), next: id.nullable() }),
    read,
    "Pass next as before with unchanged filters until null. Separate states or changes with commas.",
  ],
  "POST /jobs": [
    jobDetail,
    write,
    `Queue a job for a project. Omit agentId to use its default. Each file needs a name and base64 content. Before encoding, files may be up to ${MAX_FILE / 2 ** 20} MB each and ${MAX_START_FILES / 2 ** 20} MB together. Returns 201 on creation or 200 on replay. Service tokens share keys per project. Prefix keys by service.`,
  ],
  "GET /jobs/{id}": [
    jobDetail,
    read,
    "Accepts an ID or a job name such as PAY-1. Completion and merge are separate. Use the returned ID on other routes.",
  ],
  "GET /jobs/{id}/events": [
    z.object({ events: z.array(jobEventView) }),
    read,
    "Ascending sequence. Omit after for the latest page or start at after=0. Both bounds are exclusive. Use the last seq as after.",
  ],
  "GET /jobs/{id}/diff": [
    jobDiff,
    read,
    "Read the job change. Check truncated before treating it as complete.",
  ],
  "POST /jobs/{id}/messages": [
    ok.extend({ waitsForAnswer: z.boolean() }),
    write,
    "Steer a live job or continue a completed one. This never answers a request. With waitsForAnswer the agent reads it once its open requests are answered.",
  ],
  "POST /jobs/{id}/steps": [
    ok,
    write,
    "Send one of the returned steps. Use /messages for message or followUp, /run-next for runNext and /keep-open for keepOpen.",
  ],
  "POST /jobs/{id}/retry": [ok, write, "Retry a failed or canceled job."],
  "PUT /jobs/{id}/run-next": [
    ok,
    write,
    "Run a queued job ahead of ordinary work. Send false to undo.",
  ],
  "PUT /jobs/{id}/keep-open": [ok, write, "Wait for more messages after each turn."],
  "GET /requests": [
    z.object({ requests: z.array(requestView) }),
    read,
    "Up to 200 requests, oldest first. Use jobId and open=true for outstanding requests.",
  ],
  "POST /requests/{id}/answer": [
    ok,
    "Personal token with jobs:write",
    "Use the request ID. Answer questions with text or optionIds. Approve or deny permissions.",
  ],
  "GET /usage": [
    z.object({
      from: z.string(),
      to: z.string(),
      group: z.enum(usageGroups),
      groups: z.array(spent.extend({ key: id.nullable(), label: z.string().nullable() })),
      total: spent,
    }),
    "usage:read, or jobs:read for your own",
    "Spend by day, project, agent, person or model over whole UTC days, at most a year. costMicroUsd is in millionths of a dollar. Calls without a known price are counted in unpriced.",
  ],
  "GET /schedules": [
    z.object({ schedules: z.array(schedule) }),
    read,
    "List visible schedules. Filter by project ID.",
  ],
  "GET /schedules/{id}": [schedule, read, "Read the next run and the last result."],
  "POST /schedules": [
    schedule,
    manage,
    "Use five cron fields and an IANA time zone. Returns 201 on creation or 200 on replay with the same key.",
  ],
  "PUT /schedules/{id}": [
    schedule,
    manage,
    "Replace the schedule as its owner. Disable with enabled=false.",
  ],
  "DELETE /schedules/{id}": [ok, manage, "Remove a schedule."],
  "POST /schedules/{id}/run": [
    z.object({ jobId: id }),
    manage,
    "Start an extra run as the schedule owner.",
  ],
  "GET /projects/{id}/triggers": [
    z.object({ triggers: z.array(triggerInput.extend({ address })) }),
    manage,
    "List triggers without secrets.",
  ],
  "PUT /projects/{id}/triggers": [
    z.object({ address }),
    manage,
    "Save by name. Supply a secret on creation or rotation. Omit it to keep the current secret.",
  ],
  "DELETE /projects/{id}/triggers/{name}": [
    ok,
    manage,
    "Revoke the address. URL-encode the trigger name.",
  ],
  "POST /triggers/{org}/{id}": [
    z.object({ id, created: z.boolean() }),
    delivery,
    "Send JSON to the saved address. Up to 41,000 serialized characters. Without a key, identical payloads replay the same job. Returns 202 with its ID.",
  ],
  "GET /tokens": [
    z.object({ maxDays: z.int(), tokens: z.array(token.extend({ owner: z.string().nullable() })) }),
    session,
    "List your tokens. Administrators can see all tokens.",
  ],
  "POST /tokens": [
    token.extend({ token: z.string() }),
    session,
    "Create a token. Save its value now. Only administrators can create service tokens.",
  ],
  "DELETE /tokens/{id}": [ok, session, "Revoke a token by ID."],
};
const error = z.object({ error: z.object({ kind: z.string(), message: z.string() }) });
const content = (schema: unknown) => ({ "application/json": { schema } });
type Route = { method: string; path: string; handler: object };
function document(routes: Route[]) {
  const paths: Record<string, Record<string, object>> = {};
  for (const { method, path } of routes) {
    if (method === "ALL" || path.includes("*")) continue;
    const name = path.replace(/^\/api\/v1/, "").replace(/:(\w+)/g, "{$1}");
    const route = supported[method + " " + name];
    if (!route) continue;
    const [response, access, description] = route;
    const actions = (paths[name] ??= {});
    if (actions[method.toLowerCase()]) continue;
    // What checks the input may stand behind something else, such as a limit on the size.
    const input = routes
      .filter((r) => r.method === method && r.path === path)
      .map((r) => inputs.get(r.handler))
      .find(Boolean);
    const schema = input && z.toJSONSchema(input.schema, { io: "input", unrepresentable: "any" });
    const parameters: object[] = Array.from(name.matchAll(/\{(\w+)\}/g), ([, key]) => ({
      name: key,
      in: "path",
      required: true,
      schema: { type: "string" },
    }));
    if (input?.target === "query")
      for (const [field, type] of Object.entries(schema?.properties ?? {}))
        parameters.push({
          name: field,
          in: "query",
          required: schema?.required?.includes(field) ?? false,
          schema: type,
        });
    if (
      access === delivery ||
      (method === "POST" && ["/jobs", "/jobs/{id}/messages", "/schedules"].includes(name))
    )
      parameters.push({
        name: "Idempotency-Key",
        description: "Reuse a key with identical input to retry safely. Changed input returns 409.",
        in: "header",
        schema: { type: "string", minLength: 1, maxLength: 200 },
      });
    actions[method.toLowerCase()] = {
      description: access + ". " + description,
      security:
        access === delivery
          ? [{ trigger: [] }]
          : access.startsWith("Signed-in")
            ? [{ session: [] }]
            : [{ token: [] }, { session: [] }],
      parameters,
      ...(access === delivery && { requestBody: { required: true, content: content({}) } }),
      ...(input?.target === "json" && {
        requestBody: { required: true, content: content(schema) },
      }),
      responses: {
        "2XX": {
          description: "Success",
          content: content(z.toJSONSchema(response)),
        },
        default: {
          description:
            "400 invalid input, 401 sign-in required, 403 forbidden, 404 missing or hidden, 409 conflict, 429 rate limited, 503 unavailable.",
          content: content(z.toJSONSchema(error)),
        },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: { title: "Lictory Shift", version: "1" },
    servers: [{ url: "/api/v1" }],
    components: {
      securitySchemes: {
        token: { type: "http", scheme: "bearer" },
        trigger: {
          type: "http",
          scheme: "bearer",
          description: "The secret for this trigger address only.",
        },
        session: {
          type: "apiKey",
          in: "cookie",
          name: "__Secure-better-auth.session_token",
          description: "Sign in to the hub in a browser. Use the same origin for writes.",
        },
      },
    },
    security: [{ token: [] }],
    paths,
  };
}

const page = (title: string, body: ReturnType<typeof html>) =>
  html`<!doctype html>
    <html lang="en">
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>${title} · Lictory Shift</title>
      <style>
        :root {
          color-scheme: light dark;
          --accent: light-dark(#00604c, #75e0bd);
        }
        body {
          margin: 4rem auto;
          padding: 0 1.3rem;
          max-width: 48rem;
          font: 1rem/1.6 system-ui;
        }
        strong,
        a {
          color: var(--accent);
        }
        h1 {
          line-height: 1.15;
        }
        details {
          border-top: 1px solid #8886;
        }
        summary {
          cursor: pointer;
          padding: 0.7rem 0;
          font: 0.94rem/1.6 monospace;
          overflow-wrap: anywhere;
        }
        pre {
          overflow: auto;
          max-height: 30rem;
          background: #8881;
          padding: 1rem;
        }
        input,
        button {
          font: inherit;
          padding: 0.45rem;
          accent-color: var(--accent);
        }
        input[type="text"] {
          display: block;
          width: 95%;
          font-family: monospace;
        }
        button {
          background: var(--accent);
          border: 0;
          color: Canvas;
          border-radius: 0.35rem;
          padding: 0.5rem 1rem;
          cursor: pointer;
        }
      </style>
      <main>
        <strong>Lictory Shift</strong>
        <h1>${title}</h1>
        ${body}
      </main>
    </html>`;

export function reference(routes: Route[]) {
  let spec: ReturnType<typeof document>;
  const openapi = () => (spec ??= document(routes));
  const file = new URL("../../../cli/dist/lictory-shift", import.meta.url);
  return router()
    .get("/cli", (c) => {
      if (!existsSync(file))
        return c.text("Build the command line with pnpm --filter @lictory/shift build.", 503);
      c.header("Content-Type", "application/octet-stream");
      c.header("Cache-Control", "no-cache");
      return c.body(readFileSync(file));
    })
    .get("/openapi.json", (c) => c.json(openapi()))
    .get("/api", (c) =>
      c.html(
        page(
          "API reference",
          html`<p>
              Send <code>Authorization: Bearer $SHIFT_TOKEN</code> to <code>/api/v1</code>. Use
              <code>jobs:read</code> to follow work and <code>jobs:write</code> to start and steer
              it. Some actions, including merges, require a browser session.
            </p>
            <p>
              Repeat starts, messages and schedule creation with the same
              <code>Idempotency-Key</code> and body. A different body returns 409.
            </p>
            <p><a href="/openapi.json">OpenAPI 3.1</a> · <a href="/cli">Download the CLI</a></p>
            ${Object.entries(openapi().paths)
              .toSorted()
              .map(([path, methods]) =>
                Object.entries(methods).map(
                  ([method, op]) =>
                    html`<details>
                      <summary><strong>${method.toUpperCase()}</strong> ${path}</summary>
                      <pre tabindex="0">${JSON.stringify(op, null, 2)}</pre>
                    </details>`,
                ),
              )}`,
        ),
      ),
    )
    .get("/cli/login", async (c) => {
      // A no-referrer document submits a form with a null Origin, which the hub must refuse.
      c.header("Referrer-Policy", "same-origin");
      c.header("Cache-Control", "no-store");
      const p = await principalOf(c.var.hub, c.var.auth, c.req.raw.headers, "GET").catch(
        () => null,
      );
      if (!p)
        return c.html(
          page(
            "Connect your terminal",
            html`<p>
              <a href="/" target="_blank" rel="noopener">Sign in to Shift</a>, then
              <a href="/cli/login">reload this page</a>.
            </p>`,
          ),
        );
      const person = requireSession(p);
      return c.html(
        page(
          "Connect your terminal",
          html`<p>
              Allow the CLI to read, start and steer jobs as
              ${person.name}${can(p, "readFleet") ? " and see machines" : ""}. Revoke access in
              Settings → Tokens.
            </p>
            <p>
              Only enter the code from a terminal you control. Never use a code someone sent you.
            </p>
            <form method="post">
              <label
                >Code from the terminal<input
                  name="code"
                  type="text"
                  required
                  autocomplete="off"
                  pattern="[a-f0-9]{64}"
              /></label>
              <p><button>Connect terminal</button></p>
            </form>`,
        ),
      );
    })
    .post("/cli/login", async (c) => {
      const p = requireSession(await principalOf(c.var.hub, c.var.auth, c.req.raw.headers, "POST"));
      const { code } = await c.req.parseBody();
      if (typeof code !== "string" || !/^[a-f0-9]{64}$/.test(code))
        throw new ShiftError("invalid", "Copy the complete code from your terminal.");
      await createToken(
        c.var.hub,
        p,
        {
          name: "Shift CLI",
          service: false,
          projectIds: null,
          scopes: ["jobs:write", ...(can(p, "readFleet") ? ["machines:read" as const] : [])],
        },
        code,
      );
      return c.html(
        page("Terminal connected", html`<p>Return to your terminal. You can close this tab.</p>`),
      );
    });
}
