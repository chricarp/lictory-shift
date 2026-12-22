import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import {
  projectPolicy,
  type ModelConnectionInput,
  type ModelWire,
  type profileInput,
} from "@lictory/shift-contracts";
import { desc, eq } from "drizzle-orm";
import type { z } from "zod";
import { usageRecord } from "../../db/schema.ts";
import type { Person, Principal } from "../../domain/access.ts";
import type { Hub } from "../../domain/core.ts";
import { startJob } from "../../domain/jobs.ts";
import { claim, started } from "../../domain/leases.ts";
import { createConnection, createProfile } from "../../domain/models.ts";
import { failed, router } from "../../routes/kit.ts";
import { models } from "../../routes/models.ts";
import { usage } from "../../routes/usage.ts";
import { addNode, addOrganization } from "../../test/world.ts";

/** The app behind a real server, as nodes reach it. */
export async function listen(app: { fetch: (request: Request) => Response | Promise<Response> }) {
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        if ("closeAllConnections" in server) server.closeAllConnections();
      }),
  };
}

export const wireHarness = {
  "anthropic-messages": "claude",
  "openai-responses": "codex",
  "openai-chat": "opencode",
} as const satisfies Record<ModelWire, string>;
const providers = {
  "anthropic-messages": "anthropic",
  "openai-responses": "openai",
  "openai-chat": "self-hosted",
} as const;
/** Three dollars a million in, 30 cents cached, 15 out. */
export const price = { input: 3_000_000, cachedInput: 300_000, output: 15_000_000 };
export const SECRET = "sk-the-company-key-0123456789";

/** An organization whose one node can run any harness, many at a time. */
export async function addShop(hub: Hub) {
  const org = await addOrganization(hub, {
    policy: projectPolicy.parse({ maxConcurrentJobs: 100 }),
  });
  const { node } = await addNode(hub, org.owner, org.poolId, {
    slots: 100,
    harnesses: ["claude", "codex", "opencode"].map((id) => ({ id: id as "claude", version: "1" })),
  });
  return { ...org, node };
}
export type Shop = Awaited<ReturnType<typeof addShop>>;

let names = 0;
export async function addModel(
  hub: Hub,
  shop: Shop,
  url: string,
  {
    wire = "anthropic-messages" as ModelWire,
    by = shop.owner,
    connection = {} as Partial<ModelConnectionInput>,
    profile = {} as Partial<z.input<typeof profileInput>>,
  } = {},
) {
  const connectionId = await createConnection(hub, by, {
    name: `Models ${++names}`,
    provider: providers[wire],
    credentialKind: "workload",
    wires: [wire],
    baseUrl: url,
    secret: SECRET,
    models: [{ id: "big", price }, { id: "small", price }, { id: "other" }],
    ...connection,
  });
  const profileId = await createProfile(hub, by, {
    name: `Profile ${++names}`,
    harness: wireHarness[wire],
    connectionId,
    model: "big",
    additionalModels: ["small"],
    ...profile,
  });
  return { connectionId, profileId };
}
/** Starts a job and has the node claim it. */
export async function runJob(
  hub: Hub,
  shop: Shop,
  profileId: string,
  by: Person = shop.owner,
  projectId = shop.project.id,
) {
  const { job } = await startJob(hub, by, {
    projectId,
    title: "Fix the rounding",
    task: "Totals are off by a cent.",
    profileId,
  });
  const assignment = await claim(hub, shop.node);
  return { job, assignment };
}
export async function openAttempt(
  hub: Hub,
  shop: Shop,
  url: string,
  options: Parameters<typeof addModel>[3] = {},
) {
  const model = await addModel(hub, shop, url, options);
  const { job, assignment } = await runJob(hub, shop, model.profileId);
  await started(hub, shop.node, assignment!.attemptId, {
    leaseToken: assignment!.leaseToken,
    baseSha: "a".repeat(40),
  });
  return {
    ...model,
    jobId: job.id,
    assignment: assignment!,
    lease: { attemptId: assignment!.attemptId, leaseToken: assignment!.leaseToken },
    key: assignment!.profile.gateway!.key,
  };
}

export const recordsOf = (hub: Hub, jobId: string) =>
  hub.db
    .select()
    .from(usageRecord)
    .where(eq(usageRecord.jobId, jobId))
    .orderBy(desc(usageRecord.at));
export async function until<T>(read: () => Promise<T>, good: (value: T) => boolean): Promise<T> {
  for (let i = 0; ; i++) {
    const value = await read();
    if (good(value) || i > 200) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** The API as one person sees it once signed in. */
export function apiOf(hub: Hub, principal: Principal) {
  const api = router();
  api.onError(failed);
  api.use(async (c, next) => {
    c.set("hub", hub);
    c.set("principal", principal);
    await next();
  });
  api.route("/", models).route("/", usage);
  return async (method: string, path: string, body?: unknown) => {
    const response = await api.request(path, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? null : JSON.stringify(body),
    });
    return { status: response.status, body: JSON.parse(await response.text()) };
  };
}
