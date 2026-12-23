import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { checkpointed, completed, heldBy } from "./drills.ts";
import { openFactory, until } from "./world.ts";

const factory = await openFactory(12);

test("a node that was killed saves what its jobs had done since, and they go on from there", async () => {
  const [late, end] = [join(factory.dir, "gate-late"), join(factory.dir, "gate-end")];
  const node = await factory.node("first", { SHIFT_NODE_CHECKPOINT_SECONDS: "600" });
  const { id } = await factory.start([
    { say: "On it." },
    { write: "early.txt", text: "{attempt}\n", once: true },
    { hold: late },
    // Written after the only checkpoint, and by the first attempt alone.
    { write: "late.txt", text: "{attempt}\n", once: true },
    { hold: end },
  ]);
  await checkpointed(factory, id, "early.txt");
  const { attemptId } = heldBy(node.home);
  writeFileSync(late, "");
  const file = join(node.home, "attempts", attemptId, "workspace/late.txt");
  await until("the late work", () => existsSync(file));
  node.child.kill("SIGKILL");
  await node.restart();
  await checkpointed(factory, id, "late.txt");
  writeFileSync(end, "");
  const job = await completed(factory, id);
  expect(job.attempts[0]).toMatchObject({ id: attemptId, state: "released" });
  expect(factory.file(job.change.branch, "late.txt")).toBe(attemptId);
  // The agent goes on in its own conversation, which knows of that work.
  const said = (await factory.events(id)).map((e) => String(e.data.message));
  expect(said.filter((text) => /conversation/.test(text))).toEqual([]);
  await until("the first sandbox to go", () => !readdirSync(join(node.home, "attempts")).length);
  await until("its note to go", () => !readdirSync(join(node.home, "leases")).length);
});
