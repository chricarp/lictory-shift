import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { until, type Factory } from "./world.ts";

export type HeldLease = { attemptId: string; leaseToken: string };
/** The lease a node has on disk, while it runs or after it was killed. */
export const heldBy = (home: string) =>
  readdirSync(join(home, "leases")).map(
    (name) => JSON.parse(readFileSync(join(home, "leases", name), "utf8")) as HeldLease,
  )[0]!;

/** Two parts, each signed by the attempt that wrote it, with a gate between them. */
export const parts = (gate: string) => [
  { write: "part-1.txt", text: "{attempt}\n", once: true },
  { commit: "Part 1" },
  { write: "draft.txt", text: "{attempt}\n", once: true },
  { hold: gate },
  { write: "part-2.txt", text: "{attempt}\n" },
];
/** By what the hub knows: only that checkpoint will be resumed. */
export const checkpointed = (factory: Factory, id: string, file = "draft.txt") =>
  until(`a checkpoint with ${file}`, async () => {
    const saved = (await factory.events(id)).findLast((e) => e.type === "checkpoint");
    return saved && factory.git("ls-tree", "--name-only", String(saved.data.sha)).includes(file);
  });
export const completed = (factory: Factory, id: string, ms?: number) =>
  until(
    "the job to complete",
    async () => {
      const job = await factory.job(id);
      if (job.state === "failed") throw new Error(job.error ?? "failed");
      return job.state === "completed" && job;
    },
    ms,
  );
