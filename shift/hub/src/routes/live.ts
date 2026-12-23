import type { LiveEvent } from "@lictory/shift-contracts/api";
import { streamSSE } from "hono/streaming";
import { principalOf } from "../auth/principal.ts";
import { project } from "../db/schema.ts";
import { readableProjects } from "../domain/access.ts";
import { databaseAway } from "../domain/core.ts";
import { router } from "./kit.ts";

const topics = new Set<string>([
  "job",
  "log",
  "usage",
  "request",
  "node",
  "project",
  "settings",
] satisfies LiveEvent["topic"][]);

const PING_MS = 20_000;

/** One frame per flush. A console watches only the transcript it has open. */
export const live = router().get("/live", (c) =>
  streamSSE(c, async (stream) => {
    const { hub, auth } = c.var;
    let { principal } = c.var;
    const log = c.req.query("log");
    const pending = new Map<string, LiveEvent>();
    let wake = () => {};
    let checked = Date.now();
    let said = Date.now();
    let readable: Set<string> | undefined;
    const stop = hub.bus.subscribe((n) => {
      if (n.organizationId !== principal.organizationId || !topics.has(n.topic)) return;
      if (n.topic === "log" && log !== undefined && log !== n.id) return;
      if (n.topic === "settings" || n.topic === "project") checked = 0;
      const key = `${n.topic}:${n.id}`;
      const before = pending.get(key);
      const states =
        n.states && (!before || before.states)
          ? [...new Set([...(before?.states ?? []), ...n.states])]
          : undefined;
      pending.set(key, {
        topic: n.topic as LiveEvent["topic"],
        id: n.id,
        projectId: n.projectId,
        states,
      });
      wake();
    });
    stream.onAbort(() => {
      stop();
      wake();
    });
    try {
      await stream.writeSSE({ event: "ready", data: "" });
      while (!stream.aborted) {
        if (!pending.size)
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, PING_MS / 10);
            wake = () => (clearTimeout(timer), resolve());
          });
        // No notice comes without the database. A console that lost its stream says so, and reads
        // everything again once it has another.
        if (stream.aborted || databaseAway()) break;
        if (!pending.size && Date.now() - said < PING_MS) continue;
        said = Date.now();
        if (pending.size) await stream.sleep(250);
        const events = [...pending.values()];
        pending.clear();
        // A stream outlives a session. Membership and visibility changes force an immediate recheck.
        if (Date.now() - checked > 15_000) {
          checked = Date.now();
          const now = await principalOf(hub, auth, c.req.raw.headers, "GET").catch(() => null);
          if (!now) break;
          principal = now;
          readable = undefined;
        }
        if (!readable && events.some((e) => e.projectId)) {
          readable = new Set(
            (
              await hub.db
                .select({ id: project.id })
                .from(project)
                .where(readableProjects(principal))
            ).map((p) => p.id),
          );
        }
        const visible = events.filter((e) => !e.projectId || readable?.has(e.projectId));
        await stream.writeSSE(
          visible.length
            ? { event: "change", data: JSON.stringify(visible) }
            : { event: "ping", data: "" },
        );
      }
    } finally {
      stop();
    }
  }),
);
