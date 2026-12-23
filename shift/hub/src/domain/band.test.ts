import { expect, test } from "vitest";
import { addMember, addNode, addOrganization, openWorld } from "../test/world.ts";
import { readBand, readDoing } from "./band.ts";
import { startJob } from "./jobs.ts";
import { appendEvents, claim, started } from "./leases.ts";

const { hub, sql } = await openWorld();

test("the band shows attempts of the window with their waits, only to those who may read them", async () => {
  const { owner, organizationId, project, poolId } = await addOrganization(hub, {
    visibility: "private",
  });
  const { node } = await addNode(hub, owner, poolId);
  const run = async (title: string) => {
    await startJob(hub, owner, { projectId: project.id, title, task: title });
    const given = (await claim(hub, node))!;
    const lease = { attemptId: given.attemptId, leaseToken: given.leaseToken };
    await started(hub, node, given.attemptId, { ...lease, baseSha: "a".repeat(40) });
    return { ...lease, jobId: given.job.id };
  };
  const old = await run("Last week");
  await sql`update attempt set state='completed', started_at=now()-interval '80 hours', ended_at=now()-interval '79 hours' where id=${old.attemptId}`;
  const parked = await run("Parked");
  await sql`update attempt set state='released', cause='hub', started_at=now()-interval '30 hours', ended_at=now()-interval '29 hours' where id=${parked.attemptId}`;
  await sql`insert into job_request(id,organization_id,job_id,generation,external_id,kind,title,options,created_at)
    values('q',${organizationId},${parked.jobId},1,'q','question','Which?','[]',now()-interval '29 hours')`;
  const gone = await run("Gone");
  await sql`update attempt set state='lost', started_at=now()-interval '3 hours', ended_at=now()-interval '2 hours' where id=${gone.attemptId}`;
  const live = await run("Live");
  await appendEvents(hub, node, live.attemptId, {
    leaseToken: live.leaseToken,
    events: [
      { type: "plan", data: { itemId: "p", text: "- [x] One\n- [ ] Two" } },
      { type: "command", data: { itemId: "c", command: "pnpm test\nmore", status: "running" } },
    ].map((e, i) => ({ ...e, seq: i + 1, at: new Date().toISOString() }) as never),
  });

  const { bars, machines, more } = await readBand(hub, owner, { hours: 24 });
  expect(more).toBe(false);
  expect(machines).toHaveLength(1);
  expect(bars.map((b) => [b.title, b.outcome, b.to !== null, b.waits.map((w) => w.to)])).toEqual([
    ["Live", "running", false, []],
    ["Gone", "lost", true, []],
    ["Parked", "stopped", true, [null]],
  ]);
  expect(await readDoing(hub, owner, {})).toMatchObject([
    { jobId: live.jobId, words: "Running", what: "pnpm test", plan: { done: 1, of: 2 } },
  ]);

  const colleague = await addMember(hub, organizationId, "member");
  const stranger = (await addOrganization(hub)).owner;
  for (const other of [colleague, stranger]) {
    expect((await readBand(hub, other, { hours: 24 })).bars).toEqual([]);
    expect(await readDoing(hub, other, {})).toEqual([]);
  }
});
