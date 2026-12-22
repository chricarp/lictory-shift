import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { job, jobSession } from "../db/schema.ts";
import { addNode, addOrganization, openWorld } from "../test/world.ts";
import { messageJob, startJob } from "./jobs.ts";
import { claim, readInputs, released, started, type NodeRow } from "./leases.ts";
import { keepSession, readSession } from "./sessions.ts";

const { hub } = await openWorld();
const archive = Buffer.from([0x1f, 0x8b, 0, 255, 10, 13, 200, 128]);

async function working() {
  const org = await addOrganization(hub);
  const { node } = await addNode(hub, org.owner, org.poolId);
  const { job: row } = await startJob(hub, org.owner, {
    projectId: org.project.id,
    title: "Fix the rounding",
    task: "Totals are off by a cent.",
  });
  const run = async (by: NodeRow = node) => {
    const given = (await claim(hub, by))!;
    const lease = { attemptId: given.attemptId, leaseToken: given.leaseToken };
    await started(hub, by, given.attemptId, { ...lease, baseSha: "1".repeat(40) });
    return {
      given,
      lease,
      keep: (inputSeq: number, what = archive) =>
        keepSession(hub, by, given.attemptId, { ...lease, inputSeq }, what),
      read: () => readSession(hub, by, lease),
      giveBack: async () => {
        await released(hub, by, given.attemptId, {
          ...lease,
          reason: "Going away.",
          cause: "node",
          lastSeq: 0,
        });
        await hub.db.update(job).set({ notBefore: null }).where(eq(job.id, row.id));
      },
    };
  };
  return { org, node, row, run };
}

test("the next attempt gets the conversation back, and hears again what came after it was saved", async () => {
  const { org, node, row, run } = await working();
  const first = await run();
  await first.keep(first.given.inputCursor);
  await messageJob(hub, org.owner, row.id, "Round half to even.");
  const [heard] = (
    await readInputs(hub, node, first.given.attemptId, first.lease.leaseToken, 0)
  ).inputs.slice(-1);
  // The agent heard it, and then its machine went away before the next save.
  await readInputs(hub, node, first.given.attemptId, first.lease.leaseToken, heard!.seq);
  await first.giveBack();

  const second = await run();
  expect(await second.read()).toEqual(archive);
  expect(second.given.job.continuation).toContain("Round half to even.");
  await second.keep(second.given.inputCursor);
  await second.giveBack();
  expect((await run()).given.job.continuation).not.toContain("Round half to even.");
});

test("a conversation is for the job's own agent only, and only as long as it is up to date", async () => {
  const { row, run } = await working();
  const first = await run();
  await first.keep(0);
  const [stored] = await hub.db.select().from(jobSession).where(eq(jobSession.jobId, row.id));
  expect(stored!.archive.includes(archive)).toBe(false);
  const other = await working();
  const theirs = await other.run();
  await expect(theirs.read()).rejects.toThrow();
  // Moved to another job, it does not open.
  await theirs.keep(0);
  await hub.db
    .update(jobSession)
    .set({ archive: stored!.archive })
    .where(eq(jobSession.jobId, other.row.id));
  await expect(theirs.read()).rejects.toThrow(/key/);

  await hub.db
    .update(jobSession)
    .set({ profileId: "prf_other" })
    .where(eq(jobSession.jobId, row.id));
  await expect(first.read()).rejects.toThrow();
  await first.keep(0);
  await first.keep(0, Buffer.alloc(0));
  await expect(first.read()).rejects.toThrow();
});
