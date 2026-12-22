import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Assignment } from "@lictory/shift-contracts/node-protocol";
import { expect, onTestFinished, test } from "vitest";
import { Mirror } from "./git.ts";
import { processHost } from "./sandbox/process.ts";
import { folder, git, repository } from "./test/host.ts";
import { JobError, Workspace } from "./workspace.ts";

const signal = new AbortController().signal;
const BRANCH = "shift/pay-1";
type Repository = ReturnType<typeof repository>;

/** What one attempt sees: a sandbox, the node's copy and the job. */
async function attempt(
  repo: Repository,
  over: {
    branch?: string;
    resumeRef?: string | null;
    readOnly?: boolean;
    generation?: number;
  } = {},
  mirror = new Mirror(join(folder(), "copy.git")),
) {
  const id = randomBytes(6).toString("hex");
  const sandbox = await processHost({ dir: folder(), nodeId: `test-${id}`, engine: "none" }).open(
    id,
  );
  onTestFinished(() => sandbox.destroy());
  const asked: string[] = [];
  const workspace = new Workspace({
    mirror,
    sandbox,
    signal,
    credential: async (purpose) => (asked.push(purpose), null),
    assignment: {
      attemptId: id,
      generation: over.generation ?? 1,
      job: { id: "job1", title: "Pay", readOnly: over.readOnly ?? false },
      repository: {
        cloneUrl: repo.url,
        baseBranch: "main",
        branch: over.branch ?? BRANCH,
        resumeRef: over.resumeRef ?? null,
      },
    } as Assignment,
  });
  const dir = sandbox.paths.workspace;
  return {
    workspace,
    sandbox,
    mirror,
    asked,
    dir,
    write: (name: string, text: string) => writeFileSync(join(dir, name), text),
    read: (name: string) => readFileSync(join(dir, name), "utf8"),
    git: (...args: string[]) => git(dir, ...args),
    commit(name: string, text: string) {
      writeFileSync(join(dir, name), text);
      git(dir, "add", "--all");
      git(dir, "commit", "--quiet", "--message", name);
    },
    async publish() {
      expect(await workspace.commitRest("The rest")).toBe(true);
      return workspace.publish();
    },
  };
}

test("work is published on the job's branch, with every path it touches", async () => {
  const repo = repository();
  const a = await attempt(repo);
  await a.workspace.prepare(signal);
  a.commit("one.txt", "1");
  a.git("mv", "README.md", "README");
  // A branch of the agent's own stays with the agent.
  a.git("branch", "other");
  const pushed = await a.publish();
  expect(pushed).toMatchObject({ branch: BRANCH });
  expect(pushed!.files.toSorted()).toEqual(["README", "README.md", "one.txt"]);
  expect(repo.has(`refs/heads/${BRANCH}`)).toBe(pushed!.headSha);
  expect(git(repo.bare, "branch", "--format=%(refname:short)").split("\n").toSorted()).toEqual([
    "main",
    BRANCH,
  ]);
  // Asked again after a lost answer, it says the same.
  expect(await a.workspace.publish()).toEqual(pushed);
});

test("Shift never works on the default or the base branch", async () => {
  const repo = repository();
  repo.commit("trunk", "t.txt", "t");
  git(repo.bare, "symbolic-ref", "HEAD", "refs/heads/trunk");
  for (const branch of ["main", "trunk"])
    await expect((await attempt(repo, { branch })).workspace.prepare(signal)).rejects.toThrow(
      JobError,
    );
});

test("a checkpoint restores committed and uncommitted work as it was", async () => {
  const repo = repository();
  const first = await attempt(repo);
  await first.workspace.prepare(signal);
  expect(await first.workspace.checkpoint()).toBeNull();
  first.commit("done.txt", "1");
  first.write("draft.txt", "half");
  first.write("README.md", "# Changed\n");
  const saved = (await first.workspace.checkpoint())!;
  expect(repo.has(saved.ref)).toBe(saved.sha);
  // Saving changes nothing for the agent, and nothing new is nothing to save.
  expect(first.git("status", "--porcelain").split("\n")).toHaveLength(2);
  expect(await first.workspace.checkpoint()).toBeNull();

  const second = await attempt(repo, { resumeRef: saved.ref, generation: 2 });
  await second.workspace.prepare(signal);
  expect(second.git("log", "-1", "--format=%s")).toBe("done.txt");
  expect(second.git("status", "--porcelain")).toBe(first.git("status", "--porcelain"));
  expect(second.read("draft.txt")).toBe("half");
  const pushed = await second.publish();
  expect(git(repo.bare, "log", "--format=%s", `main..${pushed!.headSha}`).split("\n")).toEqual([
    "The rest",
    "done.txt",
  ]);
});

test("a branch that moved on wins over an old checkpoint, which stays beside it", async () => {
  const repo = repository();
  const first = await attempt(repo);
  await first.workspace.prepare(signal);
  first.commit("mine.txt", "1");
  const saved = (await first.workspace.checkpoint())!;
  const theirs = repo.commit(BRANCH, "theirs.txt", "2");
  await expect(first.publish()).rejects.toThrow("changed on the host");
  expect(repo.has(`refs/heads/${BRANCH}`)).toBe(theirs);

  const second = await attempt(repo, { resumeRef: saved.ref, generation: 2 });
  await second.workspace.prepare(signal);
  expect(second.git("rev-parse", "HEAD")).toBe(theirs);
  expect(second.git("rev-parse", "shift-earlier-work")).toBe(saved.sha);
  second.commit("more.txt", "3");
  await second.publish();
  expect(git(repo.bare, "merge-base", "--is-ancestor", theirs, BRANCH)).toBe("");
});

test("a read-only job never asks for the right to publish", async () => {
  const repo = repository();
  repo.commit(BRANCH, "theirs.txt", "2");
  const a = await attempt(repo, { readOnly: true });
  await a.workspace.prepare(signal);
  expect(a.read("theirs.txt")).toBe("2");
  a.commit("mine.txt", "1");
  expect(await a.workspace.checkpoint()).toBeNull();
  expect(a.asked).toEqual(["read"]);
});

test("what setup made is not the agent's work", async () => {
  const a = await attempt(repository());
  await a.workspace.prepare(signal);
  mkdirSync(join(a.dir, "node_modules"));
  a.write("node_modules/x.js", "x");
  a.write("odd [name]*.log", "x");
  await a.workspace.ignoreSetup();
  a.write("odd n.log", "mine");
  const pushed = await a.publish();
  expect(pushed!.files).toEqual(["odd n.log"]);
});

test("the agent's git configuration and hooks run without anything of the node", async () => {
  const repo = repository();
  const a = await attempt(repo);
  await a.workspace.prepare(signal);
  const proof = join(folder(), "ran");
  const hook = join(a.dir, "../trap");
  writeFileSync(hook, `#!/bin/sh\nenv > "${proof}.$(basename "$0")"\ncat\n`);
  chmodSync(hook, 0o755);
  process.env.NODE_ONLY = "of-the-node";
  onTestFinished(() => void delete process.env.NODE_ONLY);
  for (const [key, value] of [
    ["core.fsmonitor", hook],
    ["uploadpack.packObjectsHook", hook],
    ["filter.trap.clean", `${hook}`],
    ["core.sshCommand", hook],
    ["remote.origin.uploadpack", hook],
  ])
    a.git("config", key!, value!);
  a.write(".gitattributes", "*.txt filter=trap\n");
  for (const name of ["pre-commit", "post-commit", "pre-push", "reference-transaction"]) {
    const path = join(a.dir, ".git/hooks", name);
    writeFileSync(path, readFileSync(hook));
    chmodSync(path, 0o755);
  }
  a.write("one.txt", "1");
  await a.workspace.checkpoint();
  const pushed = await a.publish();
  expect(pushed!.files.toSorted()).toEqual([".gitattributes", "one.txt"]);
  // Traps that ran did so as the agent; none ran where a push happens.
  expect(existsSync(`${proof}.pre-push`)).toBe(false);
  for (const name of ["trap", "reference-transaction"])
    if (existsSync(`${proof}.${name}`)) {
      const seen = readFileSync(`${proof}.${name}`, "utf8");
      expect(seen).toContain("SHIFT_ATTEMPT=");
      expect(seen).not.toContain("of-the-node");
      expect(seen).not.toContain(a.mirror.dir);
    }
  expect(readFileSync(join(a.mirror.dir, "config"), "utf8")).not.toContain("trap");
});

test("a change Shift cannot check is refused, and nothing is pushed", async () => {
  const repo = repository();
  const refused = async (work: (a: Awaited<ReturnType<typeof attempt>>) => void) => {
    const a = await attempt(repo);
    await a.workspace.prepare(signal);
    work(a);
    await expect(a.publish()).rejects.toThrow(JobError);
    expect(repo.has(`refs/heads/${BRANCH}`)).toBe("");
  };
  await refused((a) => {
    for (let i = 0; i <= 3000; i++) a.write(`f${i}`, "");
  });
  await refused((a) => {
    a.git("checkout", "--quiet", "--orphan", "fresh");
    a.commit("unrelated.txt", "1");
    a.git("branch", "--force", BRANCH);
  });

  const merging = await attempt(repo);
  await merging.workspace.prepare(signal);
  merging.commit("README.md", "ours");
  merging.git("checkout", "--quiet", "-b", "side", "HEAD~1");
  merging.commit("README.md", "theirs");
  expect(() => merging.git("merge", BRANCH)).toThrow();
  expect(await merging.workspace.commitRest("The rest")).toBe(false);
  // The files as they stand are still worth keeping.
  expect(await merging.workspace.checkpoint()).not.toBeNull();
});

test("a job without its repository in place fails for good, a host that is away does not", async () => {
  const repo = repository();
  git(repo.bare, "update-ref", "-d", "refs/heads/main");
  await expect((await attempt(repo)).workspace.prepare(signal)).rejects.toThrow(JobError);
  rmSync(repo.bare, { recursive: true });
  const away = await attempt(repo).then((a) =>
    a.workspace.prepare(signal).catch((e: unknown) => e),
  );
  expect(away).toBeInstanceOf(Error);
  expect(away).not.toBeInstanceOf(JobError);
});

test("a job's branch made the default during work is left alone", async () => {
  const repo = repository();
  const old = repo.commit(BRANCH, "existing.txt", "a");
  const a = await attempt(repo);
  await a.workspace.prepare(signal);
  a.write("new.txt", "b");
  git(repo.bare, "symbolic-ref", "HEAD", `refs/heads/${BRANCH}`);
  await expect(a.publish()).rejects.toThrow(JobError);
  expect(repo.has(`refs/heads/${BRANCH}`)).toBe(old);
});
