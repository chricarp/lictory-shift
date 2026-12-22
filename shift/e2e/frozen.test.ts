import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { checkpointed, completed, heldBy, parts } from "./drills.ts";
import { openFactory, until } from "./world.ts";

const factory = await openFactory(6);

test("a node that froze and wakes up with finished work stops instead of publishing it", async () => {
  const gate = join(factory.dir, "gate-2");
  const { child: frozen, home } = await factory.node("first");
  const { id } = await factory.start(parts(gate));
  await checkpointed(factory, id);
  const lease = heldBy(home);
  frozen.kill("SIGSTOP");
  // Its agent finishes meanwhile: the supervisor finds complete work the moment it wakes.
  writeFileSync(gate, "");
  await factory.node("second");
  const job = await completed(factory, id);
  const head = factory.git("rev-parse", job.change.branch);
  expect(factory.file(job.change.branch, "part-2.txt")).toBe(job.attempts[1]!.id);

  frozen.kill("SIGCONT");
  await until("the frozen node to let go", () => !readdirSync(join(home, "leases")).length);
  expect(factory.git("rev-parse", job.change.branch)).toBe(head);
  expect(
    factory.git("for-each-ref", `refs/lictory-shift/${id}/${job.attempts[1]!.generation + 1}`),
  ).toBe("");
  expect((await factory.job(id)).attempts).toHaveLength(2);
  expect(frozen.exitCode).toBeNull();
  await until("its engine to end", () =>
    factory
      .engines()
      .every((pid) => !readFileSync(`/proc/${pid}/environ`, "utf8").includes(lease.attemptId)),
  );
});
