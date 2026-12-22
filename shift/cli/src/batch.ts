import { readFileSync } from "node:fs";
import { jobMachine } from "@lictory/shift-contracts/machines";
import { batchInput } from "@lictory/shift-contracts/automation";
import { type Client, read, UserError } from "./session.ts";
import { exits, follow, question, type WatchOptions } from "./watch.ts";
import { jobRow, table, plain } from "./print.ts";

type Options = WatchOptions & {
  budget?: string | undefined;
  until?: string | undefined;
  watch?: boolean | undefined;
};
export async function submit(client: Client, projectId: string, path: string, flags: Options) {
  const lines = readFileSync(path, "utf8")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const tasks = lines.map((s, i) => {
    const title = s.match(/^(?:[-*+]|\d+\.)\s+(?:\[ \]\s+)?(.+)$/)?.[1];
    if (title) return { title, task: title };
    try {
      return batchInput.shape.tasks.element.strict().parse(JSON.parse(s));
    } catch {
      throw new UserError(
        `Task ${i + 1} must be a Markdown list item or JSON with title and task.`,
        64,
      );
    }
  });
  const data = batchInput.parse({
    projectId,
    tasks,
    endAt: flags.until,
    limitMicroUsd: flags.budget === undefined ? undefined : Math.round(Number(flags.budget) * 1e6),
  });
  const result = await read(client.api.batches.$post({ json: data }));
  console.log(flags.json ? JSON.stringify(result) : result.id);
  return flags.watch ? batch(client, result.id, "watch", flags) : 0;
}
export async function batch({ api }: Client, id: string, command: string, flags: Options) {
  const param = { id };
  const collect = (signal?: AbortSignal) =>
    read(api.batches[":id"].$get({ param }, signal ? { init: { signal } } : undefined));
  if (command === "watch") {
    let last = "";
    const seen = new Set<string>();
    return follow(flags, async (signal) => {
      const result = await collect(signal);
      const { jobs } = result;
      const signature = JSON.stringify(jobs.map((j) => [j.state, j.openRequests, j.generation]));
      if (last !== signature)
        console.log(flags.json ? JSON.stringify(result) : table(jobs.map(jobRow)));
      last = signature;
      for (const j of jobs.filter((j) => j.openRequests)) {
        const { requests } = await read(
          api.requests.$get({ query: { jobId: j.id, open: "true" } }, { init: { signal } }),
        );
        for (const request of requests)
          if (!seen.has(request.id)) {
            console.error(question(request));
            seen.add(request.id);
          }
        if (requests.length && flags["exit-on-request"]) return 3;
      }
      if (jobs.some((j) => !j.after && exits[j.state] === undefined)) return;
      if (jobs.some((j) => j.state === "failed")) return 1;
      if (jobs.some((j) => j.state === "canceled")) return 2;
      if (jobs.every((j) => j.state === "completed")) return 0;
    });
  }
  let result = await collect();
  if (command === "cancel" || command === "retry") {
    const errors: string[] = [];
    for (const job of result.jobs) {
      if (!jobMachine.allows(job.state, command) || (command === "retry" && job.state !== "failed"))
        continue;
      try {
        await read(api.jobs[":id"].steps.$post({ param: { id: job.id }, json: { step: command } }));
      } catch (error) {
        errors.push(job.name + " " + (error as Error).message);
      }
    }
    result = await collect();
    if (errors.length) throw new UserError(errors.join("\n"));
  }
  console.log(
    flags.json
      ? JSON.stringify(result)
      : plain(
          result.jobs
            .map((j) =>
              [j.name, j.state, j.change.branch, j.change.url, j.error ?? j.summary]
                .filter(Boolean)
                .join("  "),
            )
            .join("\n"),
        ),
  );
  return 0;
}
