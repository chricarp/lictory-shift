import { fileLinks, MAX_JOB_FILES } from "@lictory/shift-contracts/files";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { job, jobFile } from "../db/schema.ts";
import { addNode, addOrganization, openWorld } from "../test/world.ts";
import { addFile, fileFor, readFile } from "./files.ts";
import { startJob } from "./jobs.ts";
import { claim } from "./leases.ts";

const { hub } = await openWorld();
const picture = Buffer.from([0x89, 0x50, 0, 255, 10]);

async function started() {
  const org = await addOrganization(hub);
  const { node } = await addNode(hub, org.owner, org.poolId);
  const { job } = await startJob(hub, org.owner, {
    projectId: org.project.id,
    title: "Fix the page",
    task: "See the picture.",
  });
  return { ...org, node, job };
}

test("a file reaches people who may read the job and the machine that runs it, and nobody else", async () => {
  const here = await started();
  const file = await addFile(hub, here.owner, here.job.id, "../wrong page.png", picture);
  expect(file.name).toBe("wrong-page.png");
  expect((await readFile(hub, here.owner, here.job.id, file.id)).content).toEqual(picture);
  const [stored] = await hub.db.select().from(jobFile).where(eq(jobFile.id, file.id));
  expect(stored!.content.includes(picture)).toBe(false);

  const lease = (await claim(hub, here.node))!;
  expect(await fileFor(hub, here.node, lease, file.id)).toEqual(picture);

  const other = await started();
  await expect(readFile(hub, other.owner, here.job.id, file.id)).rejects.toThrow();
  await expect(addFile(hub, other.owner, here.job.id, "a.png", picture)).rejects.toThrow();
  const theirs = (await claim(hub, other.node))!;
  await expect(fileFor(hub, other.node, theirs, file.id)).rejects.toThrow();
});

test("what one job keeps is bounded", async () => {
  const { owner, job } = await started();
  const { id } = await addFile(hub, owner, job.id, "a.bin", picture);
  await hub.db.update(jobFile).set({ size: MAX_JOB_FILES }).where(eq(jobFile.id, id));
  await expect(addFile(hub, owner, job.id, "b.bin", picture)).rejects.toThrow();
});

test("a job starts with its files, once for each key", async () => {
  const { owner, project, node } = await started();
  const input = {
    projectId: project.id,
    title: "Fix the page",
    task: "See the picture.",
    files: [{ name: "wrong page.png", content: picture.toString("base64") }],
  };
  const { job: made } = await startJob(hub, owner, input, "one");
  const [[, name, jobId, id]] = [...made.task.matchAll(fileLinks())] as [RegExpMatchArray];
  expect([name, jobId]).toEqual(["wrong-page.png", made.id]);
  expect((await readFile(hub, owner, made.id, id!)).content).toEqual(picture);
  const again = await startJob(hub, owner, input, "one");
  expect(again).toMatchObject({ created: false, job: { id: made.id, task: made.task } });
  expect(await hub.db.$count(jobFile, eq(jobFile.jobId, made.id))).toBe(1);

  await claim(hub, node);
  const lease = (await claim(hub, node))!;
  expect(await fileFor(hub, node, lease, id!)).toEqual(picture);
});

test("a job whose file cannot be kept does not start", async () => {
  const { owner, project } = await started();
  const files = [{ name: "empty.txt", content: "" }];
  const input = { projectId: project.id, title: "Never", task: "Never.", files };
  await expect(startJob(hub, owner, input)).rejects.toThrow();
  expect(await hub.db.$count(job, eq(job.organizationId, owner.organizationId))).toBe(1);
});
