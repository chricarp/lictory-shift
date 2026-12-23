import { createHmac } from "node:crypto";
import type { AssignedEnvironment } from "@lictory/shift-contracts/environment";
import { sameHash, type Hub } from "../domain/core.ts";
import type { JobRow } from "../domain/jobs.ts";
import { configOf } from "./connections.ts";
import { reach } from "./protocol.ts";
import { boundTo, readAssignment } from "./sessions.ts";

// The agent works in Lictory through its MCP tools: it reads the item and its specification, asks a
// person, keeps notes, gives a review's verdict. It gets a key for this attempt alone. The token that
// makes it Lictory's agent stays here.

const SECRET = "LICTORY_TOOLS_KEY";
const key = (hub: Hub, org: string, attemptId: string) =>
  "shiftlictory_" +
  createHmac("sha256", hub.config.SHIFT_SECRET)
    .update(JSON.stringify(["shift-lictory-tools", org, attemptId]))
    .digest("hex");

export function withLictory(
  hub: Hub,
  row: Pick<JobRow, "authority" | "organizationId">,
  attemptId: string,
  environment: AssignedEnvironment,
): AssignedEnvironment {
  if (row.authority !== "lictory") return environment;
  const { organizationId: org } = row;
  return {
    ...environment,
    mcpServers: {
      ...environment.mcpServers,
      lictory: {
        url: `${hub.config.SHIFT_URL}/api/v1/lictory/mcp/${org}/${attemptId}`,
        headers: { Authorization: `Bearer \${${SECRET}}` },
      },
    },
    trusted: ["lictory"],
    secrets: [
      ...environment.secrets.filter((s) => s.name !== SECRET),
      { name: SECRET, scope: "agent", value: key(hub, org, attemptId) },
    ],
  };
}

const passed = ["accept", "content-type", "mcp-protocol-version", "mcp-session-id"];
export async function serveTools(hub: Hub, org: string, attemptId: string, req: Request) {
  const given = req.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  const bound =
    given && sameHash(given, key(hub, org, attemptId)) ? await boundTo(hub, org, attemptId) : null;
  if (!bound) return Response.json({ error: "This key opens nothing any more." }, { status: 401 });
  const { lictory } = await readAssignment(hub, bound.session);
  const headers = Object.fromEntries(
    passed.flatMap((name) => {
      const value = req.headers.get(name);
      return value === null ? [] : [[name, value]];
    }),
  );
  const answer = await reach(configOf(bound.connection).url + "/api/mcp", {
    method: req.method,
    headers: { ...headers, authorization: `Bearer ${lictory.token}` },
    ...(req.method === "POST" && { body: await req.text() }),
    signal: AbortSignal.any([req.signal, AbortSignal.timeout(300_000)]),
  }).catch(() => null);
  if (!answer)
    return Response.json({ error: "Lictory did not answer. Try again." }, { status: 503 });
  const type = answer.headers.get("content-type");
  const id = answer.headers.get("mcp-session-id");
  return new Response(answer.body as BodyInit | null, {
    status: answer.status,
    headers: { ...(type && { "content-type": type }), ...(id && { "mcp-session-id": id }) },
  });
}
