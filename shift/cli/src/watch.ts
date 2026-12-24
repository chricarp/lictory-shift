import { setTimeout as delay } from "node:timers/promises";
import type { RequestView } from "@lictory/shift-contracts/api";
import { requestedAction } from "@lictory/shift-contracts/requests";
import { eventText, plain } from "./print.ts";
import { type Client, read, UserError } from "./session.ts";

export function question(r: RequestView) {
  const parts = [
    r.title,
    r.detail,
    requestedAction(r.action),
    ...r.options.map((o) => "  " + o.label),
  ];
  return plain(
    [
      ...new Set(parts.filter(Boolean)),
      `lictory-shift answer ${r.jobName} ${r.id} ${r.kind === "permission" ? "yes" : r.multiple ? "'<answer>, <answer>'" : "'<answer>'"}`,
      ...(r.kind === "permission" ? [`lictory-shift answer ${r.jobName} ${r.id} no`] : []),
    ].join("\n"),
  );
}
export const exits: Record<string, number> = { completed: 0, failed: 1, canceled: 2 };
export type WatchOptions = {
  json?: boolean | undefined;
  until?: string | undefined;
  timeout?: string | undefined;
  "exit-on-request"?: boolean | undefined;
};
export function timeout(flags: WatchOptions) {
  if (flags.timeout === undefined) return Infinity;
  const ms = Number(flags.timeout) * 1000;
  if (!Number.isFinite(ms) || ms < 1)
    throw new UserError("Use --timeout with a positive number of seconds.", 64);
  return ms;
}
// Read again by sequence after a broken connection. The deadline covers the requests themselves.
export async function follow(
  flags: WatchOptions,
  poll: (signal: AbortSignal) => Promise<number | undefined>,
) {
  const end = Date.now() + timeout(flags);
  let lost = 0;
  for (;;) {
    const left = end - Date.now();
    if (left <= 0) throw new UserError("Watch timed out. The job continues.", 4);
    let pause = 2000;
    try {
      const code = await poll(AbortSignal.timeout(Math.ceil(Math.min(left, 30_000))));
      if (code !== undefined) return code;
      lost = 0;
    } catch (error) {
      if (!(error instanceof UserError) || error.exitCode !== 5) throw error;
      if (!lost) console.error("Connection lost. Trying again…");
      if (++lost > 12) throw error;
      pause = Math.min(15000, 500 * 2 ** lost);
    }
    await delay(Math.min(pause, end - Date.now()));
  }
}
export function watch({ api }: Client, id: string, flags: WatchOptions) {
  let after = 0;
  const seen = new Set<string>();
  return follow(flags, async (signal) => {
    const options = { init: { signal } };
    const job = await read(api.jobs[":id"].$get({ param: { id } }, options));
    id = job.id;
    const param = { id };
    for (;;) {
      const { events } = await read(
        api.jobs[":id"].events.$get(
          { param, query: { after: String(after), limit: "500" } },
          options,
        ),
      );
      for (const event of events) {
        const text = flags.json
          ? JSON.stringify({ type: "event", jobId: id, event })
          : eventText(event);
        if (text !== null) console.log(text);
        after = event.seq;
      }
      if (events.length < 500) break;
    }
    if (job.openRequests) {
      const { requests } = await read(
        api.requests.$get({ query: { jobId: id, open: "true" } }, options),
      );
      for (const request of requests)
        if (!seen.has(request.id)) {
          if (flags.json)
            console.log(
              JSON.stringify({ type: "request", jobId: id, requestId: request.id, request }),
            );
          else console.error(question(request));
          seen.add(request.id);
        }
      if (requests.length && flags["exit-on-request"]) {
        if (flags.json) console.log(JSON.stringify({ type: "result", jobId: id, ...job }));
        return 3;
      }
    }
    let exit = exits[job.state];
    if (!exit && flags.until === "ready") {
      const { state, reason } = job.change.readiness;
      exit =
        state === "unsupported"
          ? 6
          : state === "ready"
            ? 0
            : state === "needs_person"
              ? 3
              : undefined;
      if (exit !== undefined && !flags.json)
        console.log(plain([job.name, job.change.headSha, state, reason].filter(Boolean).join(" ")));
    }
    if (exit !== undefined) {
      if (flags.json) console.log(JSON.stringify({ type: "result", jobId: id, ...job }));
      else if (job.error) console.error(plain(job.error));
    }
    return exit;
  });
}
