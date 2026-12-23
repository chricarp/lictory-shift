import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { change, job, outbox } from "../db/schema.ts";
import { syncChange } from "../hosts/effects.ts";
import { addMember, addNode, addOrganization, openWorld } from "../test/world.ts";
import { attention } from "./attention.ts";
import { keepJob } from "./groups.ts";
import { followUpJob, startJob } from "./jobs.ts";
import { claim, finished, started } from "./leases.ts";
import { listJobs, readJob } from "./views.ts";

const { hub } = await openWorld();
const [base, head] = ["c", "a"].map((c) => c.repeat(40)) as [string, string];

async function several() {
  const org = await addOrganization(hub);
  const on = await addNode(hub, org.owner, org.poolId);
  const { job: first } = await startJob(
    hub,
    org.owner,
    {
      projectId: org.project.id,
      title: "Pay",
      task: "Do it.",
      alsoProfileIds: [org.profileId, org.profileId],
    },
    "once",
  );
  const finish = async () => {
    const given = (await claim(hub, on.node))!;
    const lease = { leaseToken: given.leaseToken };
    await started(hub, on.node, given.attemptId, { ...lease, baseSha: base });
    await finished(hub, on.node, given.attemptId, {
      ...lease,
      outcome: "completed",
      summary: "Done.",
      error: null,
      publication: "updated",
      startSha: base,
      headSha: head,
      held: null,
      pushed: { branch: given.repository.branch, headSha: head, files: ["one.txt"] },
      lastSeq: 0,
      usage: null,
    });
    return given.job.id;
  };
  return { org, first, finish };
}
const publishes = (jobId: string) =>
  hub.db
    .select({ id: outbox.id })
    .from(outbox)
    .where(and(eq(outbox.kind, "change.publish"), eq(outbox.payload, { jobId, headSha: head })));

test("one task goes to three agents, and starting it again starts nothing more", async () => {
  const { org, first } = await several();
  const again = await startJob(
    hub,
    org.owner,
    {
      projectId: org.project.id,
      title: "Pay",
      task: "Do it.",
      alsoProfileIds: [org.profileId, org.profileId],
    },
    "once",
  );
  expect(again).toMatchObject({ created: false, job: { id: first.id } });
  const { jobs } = await listJobs(hub, org.owner);
  expect(jobs).toHaveLength(3);
  expect(new Set(jobs.map((j) => j.group?.id)).size).toBe(1);
  expect((await readJob(hub, org.owner, first.id)).peers.map((p) => p.name)).toEqual([
    "PAY-1",
    "PAY-2",
    "PAY-3",
  ]);
});

test("nothing is published before a person keeps one, and the others are dropped for good", async () => {
  const { org, finish } = await several();
  const one = await finish();
  const two = await finish();
  const third = (await listJobs(hub, org.owner)).jobs.find((j) => ![one, two].includes(j.id))!;
  await syncChange(hub, org.organizationId, one);
  const [row] = await hub.db.select().from(change).where(eq(change.jobId, one));
  expect(row).toMatchObject({ state: "pushed", number: null, problem: null });

  const viewer = await addMember(hub, org.organizationId, "viewer");
  await expect(keepJob(hub, viewer, one)).rejects.toMatchObject({ kind: "forbidden" });
  const stranger = await addOrganization(hub);
  await expect(keepJob(hub, stranger.owner, one)).rejects.toMatchObject({ kind: "not_found" });

  expect((await readJob(hub, org.owner, one)).steps).toContain("keep");
  await keepJob(hub, org.owner, one);
  await keepJob(hub, org.owner, one);
  expect((await publishes(one)).length).toBe(2);
  expect((await publishes(two)).length).toBe(1);
  const [kept, dropped, stopped] = await Promise.all(
    [one, two, third.id].map((id) => readJob(hub, org.owner, id)),
  );
  expect(kept).toMatchObject({ group: { choice: "kept" }, state: "completed" });
  expect(dropped).toMatchObject({ group: { choice: "dropped" }, state: "completed" });
  expect(stopped).toMatchObject({ group: { choice: "dropped" }, state: "canceled" });
  expect(kept!.steps).toContain("followUp");
  for (const step of ["followUp", "retry", "keep"]) {
    expect(dropped!.steps).not.toContain(step);
    expect(stopped!.steps).not.toContain(step);
  }
  await expect(followUpJob(hub, org.owner, two, "More.")).rejects.toMatchObject({
    kind: "conflict",
  });
  await expect(keepJob(hub, org.owner, two)).rejects.toMatchObject({ kind: "conflict" });
});

test("a finished group asks for one choice, not one per job", async () => {
  const { org, finish } = await several();
  await finish();
  await finish();
  expect((await attention(hub, org.owner)).total).toBe(0);
  const last = await finish();
  expect((await attention(hub, org.owner)).items).toMatchObject([
    { kind: "change_ready", action: "review" },
  ]);
  await keepJob(hub, org.owner, last);
  // No code host here: the one that was kept is left to take.
  expect((await attention(hub, org.owner)).items).toMatchObject([
    { action: "take", job: { id: last } },
  ]);
  expect(
    (await hub.db.select().from(job).where(eq(job.groupChoice, "kept"))).length,
  ).toBeGreaterThan(0);
});
