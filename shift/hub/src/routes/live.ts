import type { LiveEvent } from "@lictory/shift-contracts/api";
import { and, eq } from "drizzle-orm";
import { streamSSE } from "hono/streaming";
import { principalOf } from "../auth/principal.ts";
import { project } from "../db/schema.ts";
import { readableProjects } from "../domain/access.ts";
import { router } from "./kit.ts";

const topics = new Set<string>([
  "job",
  "request",
  "node",
  "project",
  "settings",
] satisfies LiveEvent["topic"][]);

/** Tells a client what to fetch again. Carries ids only, and only for what the person may read. */
export const live = router().get("/live", (c) =>
  streamSSE(c, async (stream) => {
    const { hub, auth } = c.var;
    let { principal } = c.var;
    const pending = new Map<string, LiveEvent>();
    let wake = () => {};
    let checked = Date.now();
    const stop = hub.bus.subscribe((n) => {
      if (n.organizationId !== principal.organizationId || !topics.has(n.topic)) return;
      // Members, roles and tokens change under these.
      if (n.topic === "settings" || n.topic === "project") checked = 0;
      pending.set(`${n.topic}:${n.id}`, {
        topic: n.topic as LiveEvent["topic"],
        id: n.id,
        ...(n.projectId && { projectId: n.projectId }),
      });
      wake();
    });
    stream.onAbort(() => {
      stop();
      wake();
    });
    await stream.writeSSE({ event: "ready", data: "" });
    let readable = new Map<string, boolean>();
    while (!stream.aborted) {
      if (!pending.size)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 20_000);
          wake = () => (clearTimeout(timer), resolve());
        });
      if (stream.aborted) break;
      // A stream outlives a session or a role, so both are read again now and then.
      if (Date.now() - checked > 15_000) {
        checked = Date.now();
        const now = await principalOf(hub, auth, c.req.raw.headers, "GET").catch(() => null);
        if (!now) break;
        principal = now;
        readable = new Map();
      }
      const events = [...pending.values()];
      pending.clear();
      if (!events.length) {
        await stream.writeSSE({ event: "ping", data: "" });
        continue;
      }
      for (const event of events) {
        if (event.projectId) {
          if (!readable.has(event.projectId))
            readable.set(
              event.projectId,
              (
                await hub.db
                  .select({ id: project.id })
                  .from(project)
                  .where(and(eq(project.id, event.projectId), readableProjects(principal)))
              ).length > 0,
            );
          if (!readable.get(event.projectId)) continue;
        }
        await stream.writeSSE({ event: "change", data: JSON.stringify(event) });
      }
      // A busy log would otherwise make clients fetch many times a second.
      await stream.sleep(250);
    }
    stop();
  }),
);
