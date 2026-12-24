import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { beforeEach, expect, test } from "vitest";
import { change } from "../db/schema.ts";
import { startJob } from "../domain/jobs.ts";
import { readFleet } from "../domain/fleet.ts";
import { me } from "../domain/organizations.ts";
import { listCandidates } from "../domain/projects.ts";
import { listJobs } from "../domain/views.ts";
import { addMember, addOrganization, openWorld } from "../test/world.ts";

const { hub } = await openWorld();
let org: Awaited<ReturnType<typeof addOrganization>>;
beforeEach(async () => {
  org = await addOrganization(hub);
});

test("only who manages a project reads who could join it, and never people of another organization", async () => {
  const colleague = await addMember(hub, org.organizationId, "member", "Priya");
  const other = await addOrganization(hub);
  await addMember(hub, other.organizationId, "member", "Stranger");
  const found = await listCandidates(hub, org.owner, org.project.id);
  expect(found.map((p) => p.id).toSorted()).toEqual(
    [org.owner.userId, colleague.userId].toSorted(),
  );
  expect(Object.keys(found[0]!).toSorted()).toEqual(["id", "name"]);
  await expect(listCandidates(hub, colleague, org.project.id)).rejects.toMatchObject({
    kind: "forbidden",
  });
  await expect(listCandidates(hub, other.owner, org.project.id)).rejects.toMatchObject({
    kind: "not_found",
  });
});

test("jobs can be read by the state of their change, within what the caller may read", async () => {
  const start = async () =>
    (await startJob(hub, org.owner, { projectId: org.project.id, title: "One", task: "Do it." }))
      .job.id;
  const [open, merged, none] = [await start(), await start(), await start()];
  await hub.db.update(change).set({ state: "open" }).where(eq(change.jobId, open));
  await hub.db.update(change).set({ state: "merged" }).where(eq(change.jobId, merged));
  const ids = async (changes: ("open" | "merged" | "none")[], who = org.owner) =>
    (await listJobs(hub, who, { changes })).jobs.map((j) => j.id).toSorted();
  expect(await ids(["open"])).toEqual([open]);
  expect(await ids(["open", "merged"])).toEqual([open, merged].toSorted());
  expect(await ids(["none"])).toEqual([none]);
  expect(await ids(["open"], (await addOrganization(hub)).owner)).toEqual([]);
});

test("the fleet and the session say which version this hub gives, and that it has none", async () => {
  const folder = mkdtempSync(join(tmpdir(), "shift-console-"));
  const release = { version: "1.2.3", image: "engine", sha256: "a".repeat(64) };
  writeFileSync(join(folder, "release.json"), JSON.stringify(release));
  writeFileSync(join(folder, "node.tar.gz"), "");
  writeFileSync(join(folder, "install.sh"), "");
  const says = async (SHIFT_NODE_BUNDLE: string) => {
    const at = { ...hub, config: { ...hub.config, SHIFT_NODE_BUNDLE } };
    return [(await readFleet(at, org.owner)).release, (await me(at, org.owner)).version];
  };
  expect(await says(folder)).toEqual(["1.2.3", "1.2.3"]);
  expect(await says(join(folder, "nothing"))).toEqual([null, null]);
  rmSync(folder, { recursive: true });
});
