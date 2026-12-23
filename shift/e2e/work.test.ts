import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { project } from "@lictory/shift-hub/db/schema";
import { followUpJob } from "@lictory/shift-hub/domain/jobs";
import { publishJob, readDiff, readPatch } from "@lictory/shift-hub/domain/work";
import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { checkpointed, completed } from "./drills.ts";
import { openFactory, script, until } from "./world.ts";

const factory = await openFactory(30);
const { hub, org } = factory;
const setup = (setupCommand: string | null) =>
  hub.db.update(project).set({ setupCommand }).where(eq(project.id, org.project.id));
const diff = (id: string) => readDiff(hub, org.owner, id);
const guard = join(factory.dir, "payments.git/hooks/pre-receive");
const refuse = (script: string) => {
  writeFileSync(guard, `#!/bin/sh\n${script}\n`);
  chmodSync(guard, 0o755);
};

test("an attempt goes on from half-written work, and what setup makes is never published", async () => {
  // Fails on a manifest that does not parse, and writes a lockfile as package managers do.
  await setup(
    `[ ! -e needs.json ] || node -e 'JSON.parse(require("fs").readFileSync("needs.json"))'; echo made > lock.json`,
  );
  const { child: node } = await factory.node("first");
  const gate = join(factory.dir, "gate-setup");
  const { id } = await factory.start([
    {
      run: `if [ -e new.txt ]; then echo '{}' > needs.json; else echo '{ half' > needs.json; echo kept > new.txt; fi`,
    },
    { hold: gate },
    { commit: "Everything" },
    { say: "Done." },
  ]);
  await checkpointed(factory, id, "new.txt");
  await until("the live change", async () => (await diff(id)).live);
  expect((await diff(id)).files.map((f) => f.path)).toEqual(["needs.json", "new.txt"]);
  node.kill("SIGTERM");
  await until("the node to stop", () => node.exitCode !== null, 30_000);
  writeFileSync(gate, "");

  await factory.node("node-1");
  const job = await completed(factory, id);
  const { branch } = job.change;
  expect(factory.git("diff", "--name-only", "main", branch).split("\n")).toEqual([
    "needs.json",
    "new.txt",
  ]);
  expect(factory.git("log", "--format=%H", `main..${branch}`, "--", "lock.json")).toBe("");
  expect((await readPatch(hub, org.owner, id)).patch.toString()).not.toContain("lock.json");
  expect(factory.file(branch, "needs.json")).toBe("{}");
  expect(job.attempts.at(-1)).toMatchObject({ publication: "updated" });
  await setup(null);
});

test("a broken filter cannot finish empty or publish an older checkpoint", async () => {
  const { id } = await factory.start([
    {
      run: "git config filter.bad.clean false && git config filter.bad.required true && echo '*.dat filter=bad' > .gitattributes && echo data > raw.dat",
    },
  ]);
  const ended = await until("capture failure", async () => {
    const job = await factory.job(id);
    return job.state === "failed" && job;
  });
  expect(ended.error).toContain("raw.dat");
  expect(ended.steps).not.toContain("publish");
});

test("a host that takes nothing leaves a patch, and publishing later needs no agent", async () => {
  refuse(`while read old head ref; do
    if git cat-file -e "$head:.github/workflows/ci.yml"; then
      echo "cannot update workflow without permission" >&2
      exit 1
    fi
  done`);
  const { id } = await factory.start([
    { write: "rounding.txt", text: "half even\n" },
    { commit: "Round half to even" },
    { run: "mkdir -p .github/workflows && echo ci > .github/workflows/ci.yml" },
    { say: "Totals now add up." },
  ]);
  const kept = await completed(factory, id);
  expect(kept.attempts).toMatchObject([
    {
      publication: "kept",
      headSha: (await diff(id)).head,
      startSha: factory.git("rev-parse", "main"),
    },
  ]);
  expect(kept.change.problem).toContain("workflow");
  expect(factory.git("for-each-ref", `refs/heads/${kept.change.branch}`)).toBe("");
  expect(kept.steps).toContain("publish");
  expect(
    factory.git("for-each-ref", "refs/lictory-shift", `refs/heads/${kept.change.branch}`),
  ).not.toContain(id);
  const { live, files, head } = await diff(id);
  expect([live, files.map((f) => f.path)]).toEqual([
    false,
    [".github/workflows/ci.yml", "rounding.txt"],
  ]);

  const mail = join(factory.dir, "change.patch");
  writeFileSync(mail, (await readPatch(hub, org.owner, id)).patch);
  const clone = join(factory.dir, "clone");
  factory.git("clone", "--quiet", ".", clone);
  factory.git("-C", clone, "am", "--quiet", mail);
  expect(factory.git("-C", clone, "log", "--format=%s", "main~2..main").split("\n")).toEqual([
    "Fix the rounding",
    "Round half to even",
  ]);
  expect(factory.git("-C", clone, "log", "-1", "--format=%(trailers:key=Shift-Requested-By)")).toBe(
    "Shift-Requested-By: Olivia Owner",
  );

  rmSync(guard);
  const said = (await factory.events(id)).filter((e) => e.type === "message").length;
  await publishJob(hub, org.owner, id);
  const job = await completed(factory, id);
  expect(job.attempts[1]).toMatchObject({
    reason: "publish",
    publication: "updated",
    headSha: head,
  });
  expect(factory.git("rev-parse", job.change.branch)).toBe(head);
  expect(job.change.problem).toBeNull();
  expect(job.summary).toContain("Totals now add up.");
  expect((await factory.events(id)).filter((e) => e.type === "message")).toHaveLength(said);
});

test("a follow-up that takes everything back empties the branch and the change", async () => {
  const { id } = await factory.start([{ write: "wrong.txt", text: "no\n" }]);
  const first = await completed(factory, id);
  await followUpJob(hub, org.owner, id, script([{ git: ["rm", "--quiet", "wrong.txt"] }]));
  const job = await completed(factory, id);
  expect(job.attempts.map((a) => a.publication)).toEqual(["updated", "emptied"]);
  expect(job.change.headSha).not.toBe(first.change.headSha);
  expect(factory.git("rev-parse", job.change.branch)).toBe(job.change.headSha);
  expect(factory.git("diff", "--name-only", "main", job.change.branch)).toBe("");
  expect((await diff(id)).files).toEqual([]);
});
