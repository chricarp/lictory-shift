import { scheduleInput } from "@lictory/shift-contracts";
import { eq, sql } from "drizzle-orm";
import { beforeEach, expect, test } from "vitest";
import { job, project, schedule } from "../db/schema.ts";
import { addMember, addNode, addOrganization, openWorld } from "../test/world.ts";
import type { Person } from "./access.ts";
import { changeMember } from "./organizations.ts";
import { runSchedules, saveSchedule } from "./schedules.ts";

const { hub } = await openWorld();
let org: Awaited<ReturnType<typeof addOrganization>>;
beforeEach(async () => {
  org = await addOrganization(hub);
  await addNode(hub, org.owner, org.poolId);
});

const plan = (by: Person = org.owner, over = {}) =>
  saveSchedule(
    hub,
    by,
    scheduleInput.parse({
      projectId: org.project.id,
      title: "Update dependencies",
      task: "Update them.",
      cron: "0 3 * * *",
      ...over,
    }),
  );
const due = (id: string) =>
  hub.db
    .update(schedule)
    .set({ nextRunAt: sql`now() - interval '1 minute'` })
    .where(eq(schedule.id, id));
const read = async (id: string) =>
  (await hub.db.select().from(schedule).where(eq(schedule.id, id)))[0]!;
const night = async (id: string) => {
  await due(id);
  await runSchedules(hub);
  return read(id);
};
const pause = (pausedAt: Date | null) =>
  hub.db.update(project).set({ pausedAt }).where(eq(project.id, org.project.id));

test("what passes skips a night and says so, and the first run after it clears that", async () => {
  const { id } = await plan();
  await pause(new Date());
  await night(id);
  const skipped = await night(id);
  expect(skipped).toMatchObject({ enabled: true, skipped: 2, lastJobId: null });
  expect(skipped.problem).toBeTruthy();
  expect(skipped.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
  await pause(null);
  const ran = await night(id);
  expect(ran).toMatchObject({ enabled: true, skipped: 0, problem: null });
  expect(await hub.db.select().from(job).where(eq(job.id, ran.lastJobId!))).toHaveLength(1);
});

test("a run that is still going is not started twice", async () => {
  const { id } = await plan();
  const { lastJobId } = await night(id);
  expect(await night(id)).toMatchObject({ enabled: true, skipped: 1, lastJobId });
});

test("only what a person has to set right turns it off", async () => {
  const maintainer = await addMember(hub, org.organizationId, "owner", "Max");
  const { id } = await plan(maintainer);
  await changeMember(hub, org.owner, maintainer.userId, null);
  const off = await read(id);
  expect(off).toMatchObject({ enabled: false, nextRunAt: null });
  expect(off.problem).toBeTruthy();
});

test("removing owners while their schedules run ends in no deadlock", async () => {
  const people = await Promise.all(
    Array.from({ length: 6 }, (_, i) => addMember(hub, org.organizationId, "owner", `P${i}`)),
  );
  const ids = [];
  for (const p of people) ids.push((await plan(p)).id);
  for (const id of ids) await due(id);
  await Promise.all([
    runSchedules(hub),
    ...people.map((p) => changeMember(hub, org.owner, p.userId, null)),
    runSchedules(hub),
  ]);
  for (const id of ids) expect(await read(id)).toMatchObject({ enabled: false });
});
