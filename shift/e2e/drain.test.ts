import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { checkpointed, completed, parts } from "./drills.ts";
import { openFactory, until } from "./world.ts";

const factory = await openFactory(30);

test("a node that is told to stop saves the work and gives the job back at once", async () => {
  const gate = join(factory.dir, "gate-3");
  const { child: node } = await factory.node("first");
  const { id } = await factory.start(parts(gate));
  await checkpointed(factory, id);
  node.kill("SIGTERM");
  await until("the node to stop", () => node.exitCode !== null, 30_000);
  expect(node.exitCode).toBe(0);
  expect(factory.engines()).toEqual([]);
  const given = await factory.job(id);
  expect(given).toMatchObject({ state: "queued", attempts: [{ state: "released" }] });
  writeFileSync(gate, "");
  await factory.node("second");
  const job = await completed(factory, id);
  expect(factory.file(job.change.branch, "part-1.txt")).toBe(job.attempts[0]!.id);
  expect(factory.file(job.change.branch, "part-2.txt")).toBe(job.attempts[1]!.id);
});
