import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NODE_API } from "@lictory/shift-contracts/node-protocol";
import { expect, test } from "vitest";
import { checkpointed, completed, heldBy, parts } from "./drills.ts";
import { openFactory, until } from "./world.ts";

const factory = await openFactory(6);
/** Calls the hub as a node that kept everything it knew. */
async function impersonate(home: string, attemptId: string, step: string, body: object) {
  const { credential } = JSON.parse(readFileSync(join(home, "node.json"), "utf8"));
  const res = await fetch(`${factory.url}${NODE_API}/attempts/${attemptId}/${step}`, {
    method: "POST",
    headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test("a killed node's job is finished elsewhere and the node can publish nothing when it returns", async () => {
  const gate = join(factory.dir, "gate-1");
  const first = await factory.node("first");
  const { id } = await factory.start(parts(gate));
  await checkpointed(factory, id);
  const lease = heldBy(first.home);

  first.child.kill("SIGKILL");
  // Nothing of the attempt outlives its supervisor.
  await until("the first engine to end", () => factory.engines().length === 0, 15_000);
  const second = await factory.node("second");
  writeFileSync(gate, "");
  const job = await completed(factory, id);

  const { branch } = job.change;
  const [lost, won] = job.attempts;
  expect(lost).toMatchObject({ machine: "first", state: "lost" });
  expect(won).toMatchObject({ machine: "second", state: "completed", reason: "recovery" });
  expect(factory.file(branch, "part-1.txt")).toBe(lost!.id);
  expect(factory.file(branch, "draft.txt")).toBe(lost!.id);
  expect(factory.file(branch, "part-2.txt")).toBe(won!.id);
  // The snapshot of uncommitted work was taken up as such and is no commit of the branch.
  expect(factory.git("log", "--format=%s", `main..${branch}`)).not.toContain("Work in progress");

  const head = factory.git("rev-parse", branch);
  const { leaseToken } = lease;
  for (const [step, body] of [
    ["git-credential", { leaseToken, purpose: "publish" }],
    [
      "events",
      {
        leaseToken,
        events: [
          {
            seq: 1,
            type: "message",
            at: new Date().toISOString(),
            data: { itemId: "x", text: "x" },
          },
        ],
      },
    ],
    [
      "finish",
      {
        leaseToken,
        outcome: "completed",
        summary: null,
        error: null,
        pushed: { branch, headSha: "a".repeat(40), files: ["x"] },
        lastSeq: 0,
        usage: null,
      },
    ],
  ] as const)
    expect(await impersonate(first.home, lease.attemptId, step, body)).toMatchObject({
      status: 409,
      body: { error: { kind: "lease_lost" } },
    });

  second.child.kill("SIGTERM");
  await until("the second node to stop", () => second.child.exitCode !== null);
  await first.restart();
  // It hands back what it held and is told that this is over.
  await until("the old lease to go", () => !readdirSync(join(first.home, "leases")).length);
  expect(readdirSync(join(first.home, "attempts"))).toEqual([]);
  expect(factory.git("rev-parse", branch)).toBe(head);
  // And it works again.
  const { id: next } = await factory.start([{ write: "next.txt", text: "{attempt}\n" }]);
  expect((await completed(factory, next)).attempts).toMatchObject([
    { machine: "first", state: "completed" },
  ]);
});
