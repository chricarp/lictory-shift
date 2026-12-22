import { write } from "@lictory/shift-hub/domain/core";
import { createJob } from "@lictory/shift-hub/domain/jobs";
import { expect, test } from "vitest";
import { completed } from "./drills.ts";
import { openFactory, script } from "./world.ts";

const factory = await openFactory(30);
const { hub, org } = factory;

test("a review sees the change and leaves nothing on the host, whatever its agent commits", async () => {
  await factory.node("node-1");
  const { change } = await completed(
    factory,
    (await factory.start([{ write: "rounding.txt", text: "half even\n" }])).id,
  );
  const before = factory.git("for-each-ref", "refs/heads");

  const { job } = await write(hub, org.owner.organizationId, (w) =>
    createJob(
      w,
      org.project,
      {
        title: "Review the rounding",
        // Two commits, one of them on another branch, and a file nobody committed.
        task: script([
          { git: ["mv", "rounding.txt", "seen.txt"] },
          { commit: "Approve this" },
          { git: ["branch", "sneaky"] },
          { write: "draft.txt", text: "more\n" },
          { say: "Looks right." },
        ]),
        priority: "normal",
        interactive: false,
        profileId: null,
        requestedBy: org.owner.userId,
        baseBranch: "main",
        branch: change.branch!,
        source: { kind: "review", key: "review-1", label: "Review" },
      },
      { kind: "system", id: "shift", name: "Shift" },
    ),
  );
  // The move only works in the change under review.
  expect((await completed(factory, job.id)).summary).toContain("Looks right.");
  expect(factory.git("for-each-ref", "refs/heads")).toBe(before);
  expect(factory.git("for-each-ref", `refs/lictory-shift/${job.id}`)).toBe("");
  expect((await factory.events(job.id)).map((e) => e.type)).not.toContain("checkpoint");
});
