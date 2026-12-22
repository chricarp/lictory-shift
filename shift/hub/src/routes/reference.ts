import { existsSync, readFileSync } from "node:fs";
import { jobDetail, jobEventView, jobView, requestView } from "@lictory/shift-contracts/api";
import { jobDiff } from "@lictory/shift-contracts/work";
import { html } from "hono/html";
import { z } from "zod";
import { principalOf } from "../auth/principal.ts";
import { createToken } from "../auth/tokens.ts";
import { can } from "../domain/access.ts";
import { ShiftError } from "../domain/core.ts";
import { requireSession } from "../domain/organizations.ts";
import { inputs, router } from "./kit.ts";

const output: Record<string, z.ZodType> = {
  "GET /jobs": z.object({ jobs: z.array(jobView), next: z.string().nullable() }),
  "POST /jobs": jobDetail,
  "GET /jobs/{id}": jobDetail,
  "GET /jobs/{id}/events": z.object({ events: z.array(jobEventView) }),
  "GET /jobs/{id}/diff": jobDiff,
  "GET /requests": z.object({ requests: z.array(requestView) }),
};
const content = (schema: unknown) => ({ "application/json": { schema } });
type Route = { method: string; path: string; handler: object };
function document(routes: Route[]) {
  const paths: Record<string, Record<string, object>> = {};
  for (const { method, path, handler } of routes) {
    if (method === "ALL" || path.includes("*")) continue;
    const name = path.replace(/^\/api\/v1/, "").replace(/:(\w+)/g, "{$1}");
    const actions = (paths[name] ??= {});
    if (actions[method.toLowerCase()]) continue;
    const input = inputs.get(handler);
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
    if (method === "POST" && /^\/jobs(?:\/\{id\}\/(messages|follow-ups))?$/.test(name))
      parameters.push({
        name: "Idempotency-Key",
        in: "header",
        schema: { type: "string", minLength: 1, maxLength: 200 },
      });
    const response = output[method + " " + name];
    actions[method.toLowerCase()] = {
      parameters,
      ...(input?.target === "json" && {
        requestBody: { required: true, content: content(schema) },
      }),
      responses: {
        "2XX": {
          description: "Success",
          ...(response && { content: content(z.toJSONSchema(response)) }),
        },
        default: { description: "Error with error.kind and error.message" },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: { title: "Lictory Shift", version: "1" },
    servers: [{ url: "/api/v1" }],
    components: { securitySchemes: { token: { type: "http", scheme: "bearer" } } },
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
              Repeat starts and messages with the same <code>Idempotency-Key</code> and body. A
              different body returns 409.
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
              ${
                can(p, "manageOwners")
                  ? html`<p>
                      <label
                        ><input type="checkbox" name="config" /> Also configure projects, rules and
                        agents</label
                      >
                    </p>`
                  : null
              }
              <p><button>Connect terminal</button></p>
            </form>`,
        ),
      );
    })
    .post("/cli/login", async (c) => {
      const p = requireSession(await principalOf(c.var.hub, c.var.auth, c.req.raw.headers, "POST"));
      const { code, config } = await c.req.parseBody();
      if (typeof code !== "string" || !/^[a-f0-9]{64}$/.test(code))
        throw new ShiftError("invalid", "Copy the complete code from your terminal.");
      await createToken(
        c.var.hub,
        p,
        {
          name: "Shift CLI",
          service: false,
          projectIds: null,
          scopes: [
            "jobs:write",
            ...(can(p, "readFleet") ? ["fleet:read" as const] : []),
            ...(config ? ["config:write" as const] : []),
          ],
        },
        code,
      );
      return c.html(
        page("Terminal connected", html`<p>Return to your terminal. You can close this tab.</p>`),
      );
    });
}
