import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Assignment } from "@lictory/shift-contracts/node-protocol";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { HostError, diskFailed, type GitCredential, Mirror, MirrorError } from "./git.ts";
import type { Secret } from "./leaks.ts";
import { objectPath } from "./lfs.ts";
import { processHost } from "./sandbox/process.ts";
import { folder, git, repository, serve } from "./test/host.ts";
import { largeFiles, pointerTo } from "./test/lfs.ts";
import { JobError, LeakError, Workspace } from "./workspace.ts";

const signal = new AbortController().signal;
const BRANCH = "shift/pay-1";
type Repository = Pick<ReturnType<typeof repository>, "url"> & { credential?: GitCredential };

/** What the hub keeps when the host does not take the work. */
function hub() {
  const file = join(folder(), "work.bundle");
  const kept = {
    head: null as string | null,
    put: async (at: { head: string }, from: string) => {
      copyFileSync(from, file);
      kept.head = at.head;
    },
    get: async (to: string) => copyFileSync(file, to),
    ended: (): Promise<string[]> => Promise.resolve([]),
  };
  return kept;
}

/** What one attempt sees: a sandbox, the node's copy and the job. */
async function attempt(
  repo: Repository,
  over: {
    branch?: string;
    fresh?: boolean;
    baseSha?: string;
    shared?: boolean;
    resumeRef?: string | null;
    resumeSha?: string | null;
    branchSha?: string | null;
    secrets?: Assignment["environment"]["secrets"];
    /** What the agent could write into its work. */
    known?: Secret[];
    baseBranch?: string;
    trailers?: string[];
    keeper?: ReturnType<typeof hub>;
    /** The agent was done before. */
    publishOnly?: boolean;
    readOnly?: boolean;
    patchOnly?: boolean;
    reviewHeadSha?: string;
    generation?: number;
    hurry?: AbortSignal;
    /** The node's folder, when an earlier attempt left something there. */
    kept?: string;
    /** Just before its sandbox opens. */
    opening?: () => Promise<void>;
  } = {},
  mirror = new Mirror(join(folder(), "copy.git")),
) {
  const id = randomBytes(6).toString("hex");
  const host = processHost({ dir: folder(), nodeId: `test-${id}`, engine: "none" });
  const sandbox = await host.open(id);
  onTestFinished(() => host.remove(id));
  let opened = 0;
  const asked: string[] = [];
  const said: string[] = [];
  const keeper = over.keeper ?? hub();
  const kept = over.kept ?? join(folder(), "kept");
  const workspace = new Workspace({
    mirror,
    open: over.publishOnly
      ? null
      : async () => (await over.opening?.(), opened++ ? host.open(id) : sandbox),
    signal,
    keeper,
    dir: kept,
    secrets: over.known ?? [],
    ...(over.hurry && { hurry: over.hurry }),
    say: (message) => void said.push(message),
    credential: async (purpose) => (asked.push(purpose), repo.credential ?? null),
    assignment: {
      attemptId: id,
      generation: over.generation ?? 1,
      environment: { secrets: over.secrets ?? [] },
      job: {
        id: "job1",
        title: "Pay",
        readOnly: over.readOnly ?? false,
        ...(over.reviewHeadSha && { reviewHeadSha: over.reviewHeadSha }),
        trailers: over.trailers ?? [],
      },
      repository: {
        cloneUrl: repo.url,
        baseBranch: over.baseBranch ?? "main",
        setupBranch: "main",
        setupCommand: "install",
        branch: over.branch ?? BRANCH,
        fresh: over.fresh,
        patchOnly: over.patchOnly,
        ...(over.baseSha && { baseSha: over.baseSha }),
        shared: over.shared,
        resumeRef: over.resumeRef ?? null,
        resumeSha: over.resumeSha ?? null,
        branchSha: over.branchSha ?? null,
      },
    } as Assignment,
  });
  const dir = sandbox.paths.workspace;
  return {
    workspace,
    sandbox,
    archive: join(kept, `job1.${id}.tar.gz`),
    mirror,
    asked,
    said,
    keeper,
    dir,
    write(name: string, text: string) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
    },
    remove: (name: string) => rmSync(join(dir, name), { recursive: true }),
    has: (name: string) => existsSync(join(dir, name)),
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

test("image discovery and checkout see the same fetch even if the base moves", async () => {
  const repo = repository();
  const a = await attempt(repo, {
    opening: async () => {
      expect(await a.workspace.baseFile(["README.md"])).toBe("# Payments\n");
      repo.commit("main", "README.md", "other");
    },
  });
  const fetch = vi.spyOn(a.mirror, "fetch");
  const ready = await a.workspace.prepare(signal);
  expect(ready.base).not.toBe(repo.has("refs/heads/main"));
  expect(a.read("README.md")).toBe("# Payments\n");
  expect(fetch).toHaveBeenCalledTimes(1);
  writeFileSync(join(a.mirror.dir, "stores.tar"), "cached");
  await expect(
    a.mirror.fetch(
      { url: repo.url, credential: null },
      [{ from: "refs/heads/gone", to: "refs/x/gone" }],
      ready.base,
      signal,
    ),
  ).rejects.toThrow();
  expect(readFileSync(join(a.mirror.dir, "stores.tar"), "utf8")).toBe("cached");
});

test("work is published on the job's branch, with every path it touches", async () => {
  const repo = repository();
  const a = await attempt(repo);
  await a.workspace.prepare(signal);
  a.commit("one.txt", "1");
  a.git("mv", "README.md", "README");
  // A branch of the agent's own stays with the agent.
  a.git("branch", "other");
  const outcome = await a.publish();
  expect(outcome).toMatchObject({ publication: "updated", pushed: { branch: BRANCH } });
  expect(outcome.pushed!.files.toSorted()).toEqual(["README", "README.md", "one.txt"]);
  expect(repo.has(`refs/heads/${BRANCH}`)).toBe(outcome.headSha);
  expect(git(repo.bare, "branch", "--format=%(refname:short)").split("\n").toSorted()).toEqual([
    "main",
    BRANCH,
  ]);
  // Asked again after a lost answer, it says the same.
  expect(await a.workspace.publish()).toEqual(outcome);
});

test("a new job never adopts a pre-existing branch", async () => {
  const repo = repository();
  repo.commit(BRANCH, "other.txt", "someone else's work");
  const a = await attempt(repo, { fresh: true });
  await expect(a.workspace.prepare(signal)).rejects.toThrow("already exists");
});

test("a job starts at the commit it was made for, as long as the base branch has it", async () => {
  const repo = repository();
  const failed = repo.commit("main", "broken.txt", "1");
  repo.commit("main", "newer.txt", "2");
  const a = await attempt(repo, { fresh: true, baseSha: failed });
  await a.workspace.prepare(signal);
  expect([a.has("broken.txt"), a.has("newer.txt")]).toEqual([true, false]);
  const elsewhere = repo.commit("aside", "aside.txt", "3");
  const b = await attempt(repo, { fresh: true, baseSha: elsewhere, branch: "shift/pay-2" });
  await b.workspace.prepare(signal);
  expect([b.has("aside.txt"), b.has("newer.txt")]).toEqual([false, true]);
});

test.each(["another job", "this job"])(
  "a damaged copy that %s makes again costs a running job nothing",
  async (who) => {
    const repo = repository();
    repo.commit(BRANCH, "earlier.txt", "1");
    repo.commit("main", "newer.txt", "2");
    const a = await attempt(repo);
    await a.workspace.prepare(signal);
    a.write("mine.txt", "1");
    expect(await a.workspace.checkpoint()).not.toBeNull();
    execFileSync("sh", ["-c", 'rm -rf "$1/objects"/*', "sh", a.mirror.dir]);
    if (who === "another job")
      await (await attempt(repo, { branch: "shift/pay-2" }, a.mirror)).workspace.prepare(signal);
    a.write("mine.txt", "2");
    const saved = (await a.workspace.checkpoint())!;
    expect(git(repo.bare, "show", `${saved.sha}:mine.txt`)).toBe("2");
    const { headSha, pushed } = await a.publish();
    expect(pushed!.files.toSorted()).toEqual(["earlier.txt", "mine.txt"]);
    expect(repo.has(`refs/heads/${BRANCH}`)).toBe(headSha);
  },
);

test("a copy with unreadable contents is this machine's fault and made again for the next try", async () => {
  const repo = repository();
  repo.commit("main", "large.txt", randomBytes(300_000).toString("hex"));
  const a = await attempt(repo);
  await a.workspace.prepare(signal);
  git(a.mirror.dir, "repack", "-adq");
  const packs = join(a.mirror.dir, "objects/pack");
  const pack = join(
    packs,
    readdirSync(packs).find((n) => n.endsWith(".pack"))!,
  );
  const bytes = readFileSync(pack);
  chmodSync(pack, 0o600);
  // Its commits are still fine.
  writeFileSync(pack, bytes.fill(7, bytes.length >> 1, (bytes.length >> 1) + 4000));
  const again = async () =>
    (await attempt(repo, { branch: "shift/pay-2" }, a.mirror)).workspace.prepare(signal);
  await expect(again()).rejects.toThrow(MirrorError);
  await again();
  a.write("mine.txt", "1");
  expect(await a.publish()).toMatchObject({ publication: "updated" });
});

test("a disk that takes no more is never the code host's fault, and loses no saved work", async () => {
  const repo = repository();
  const full = "fatal: write error: No space left on device";
  expect(diskFailed(`error: x\n${full}`)).toBe(true);
  expect(diskFailed(`remote: ${full}`)).toBe(false);
  const first = await attempt(repo, { readOnly: true });
  await first.workspace.prepare(signal);
  first.write("mine.txt", "1");
  const { sha } = (await first.workspace.checkpoint())!;
  const keeper = { ...first.keeper, get: () => Promise.reject(new Error("ENOSPC: " + full)) };
  const next = await attempt(repo, { keeper, resumeSha: sha, generation: 2 });
  await expect(next.workspace.prepare(signal)).rejects.toThrow(MirrorError);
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
  const { headSha } = await second.publish();
  expect(git(repo.bare, "log", "--format=%s", `main..${headSha}`).split("\n")).toEqual([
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
  await expect(first.publish()).rejects.toThrow(JobError);
  expect(repo.has(`refs/heads/${BRANCH}`)).toBe(theirs);

  const second = await attempt(repo, { resumeRef: saved.ref, generation: 2 });
  await second.workspace.prepare(signal);
  expect(second.git("rev-parse", "HEAD")).toBe(theirs);
  expect(second.git("rev-parse", "shift-earlier-work")).toBe(saved.sha);
  second.commit("more.txt", "3");
  await second.publish();
  expect(git(repo.bare, "merge-base", "--is-ancestor", theirs, BRANCH)).toBe("");
});

test("a read-only job never asks for the right to publish, and what it wrote stays with the hub", async () => {
  const repo = repository();
  const head = repo.commit(BRANCH, "theirs.txt", "2");
  const a = await attempt(repo, { readOnly: true });
  await a.workspace.prepare(signal);
  expect(a.read("theirs.txt")).toBe("2");
  a.commit("mine.txt", "1");
  expect(await a.workspace.checkpoint()).toMatchObject({ ref: "hub" });
  expect(a.asked).toEqual(["read"]);

  const review = await attempt(repo, { readOnly: true, reviewHeadSha: head });
  await review.workspace.prepare(signal);
  review.commit("mine.txt", "1");
  expect(await review.workspace.checkpoint()).toBeNull();
});

test("where Shift may not push, the hub has the change, and a code host connected later gets it", async () => {
  const repo = repository();
  const keeper = hub();
  const first = await attempt(repo, { keeper, patchOnly: true });
  await first.workspace.prepare(signal);
  first.write("one.txt", "1");
  expect(await first.workspace.checkpoint()).toMatchObject({ ref: "hub" });
  const kept = await first.publish();
  expect(kept).toMatchObject({ publication: "kept", pushed: { files: ["one.txt"] } });
  expect(keeper.head).toBe(kept.headSha);

  // A person asks for less, until nothing is left.
  const second = await attempt(repo, { keeper, patchOnly: true, resumeSha: kept.headSha });
  await second.workspace.prepare(signal);
  second.remove("one.txt");
  expect(await second.publish()).toMatchObject({ publication: "emptied", pushed: { files: [] } });
  expect([...first.asked, ...second.asked]).toEqual(["read", "read"]);

  const later = await attempt(repo, { keeper, resumeSha: kept.headSha, publishOnly: true });
  await later.workspace.prepare(signal);
  expect(await later.workspace.publish()).toMatchObject({ publication: "updated" });
  expect(repo.has(`refs/heads/${BRANCH}`)).toBe(kept.headSha);
});

/** Installs what `needs` names, and notes it in a lockfile as package managers do. */
const install = (a: Awaited<ReturnType<typeof attempt>>) => async () => {
  const needs = a.read("needs.json");
  if (needs.includes("<<")) throw new JobError("The setup command ended with code 1.");
  a.write("installed/x.js", needs);
  a.write("lock.json", `locks ${needs}`);
};
function withSetup() {
  const repo = repository();
  repo.commit("main", "needs.json", "a");
  return repo;
}

test("what setup made is not the agent's work, also when it commits everything", async () => {
  const repo = withSetup();
  const a = await attempt(repo);
  await a.workspace.prepare(signal);
  await a.workspace.setup(async () => {
    await install(a)();
    a.write("odd [name]*.log", "x");
  });
  a.write("odd n.log", "mine");
  a.commit("docs.md", "text");
  a.write("installed/more.js", "the agent's own");
  const saved = (await a.workspace.checkpoint())!;
  expect(git(repo.bare, "diff", "--name-only", "main", saved.sha).split("\n")).toEqual([
    "docs.md",
    "installed/more.js",
    "odd n.log",
  ]);
  const { pushed } = await a.publish();
  expect(pushed!.files).toEqual(["docs.md", "installed/more.js", "odd n.log"]);
  for (const sha of [saved.sha, pushed!.headSha]) {
    expect(
      git(
        repo.bare,
        "log",
        "--format=%H",
        `main..${sha}`,
        "--",
        "lock.json",
        ":(literal)odd [name]*.log",
      ),
    ).toBe("");
    expect((await a.workspace.change(sha)).patch).not.toContain("lock.json");
  }
  // Nothing went from the folder the agent sees.
  expect(a.has("lock.json")).toBe(true);
});

test.each(["merge", "rebase"])(
  "a base the agent brings in by %s stays in history when setup output leaves it",
  async (how) => {
    const repo = withSetup();
    repo.commit("main", "lock.json", "old");
    const first = await attempt(repo);
    await first.workspace.prepare(signal);
    first.commit("mine.ts", "1");
    const { headSha: before } = await first.publish();
    const main = (repo.commit("main", "lock.json", "new"), repo.commit("main", "theirs.ts", "2"));

    const a = await attempt(repo, { generation: 2 });
    await a.workspace.prepare(signal);
    await a.workspace.setup(async () => {
      a.write("lock.json", "made by setup");
      a.write("installed/x.js", "made by setup");
    });
    a.commit("more.ts", "2");
    a.git(how, how === "merge" ? "--no-edit" : "--quiet", "-Xours", "origin/main");
    const { headSha } = await a.publish();
    for (const earlier of [main, before])
      expect(git(repo.bare, "merge-base", "--is-ancestor", earlier, headSha)).toBe("");
    expect(git(repo.bare, "diff", "--name-only", main, headSha, "--", "*.ts").split("\n")).toEqual([
      "mine.ts",
      "more.ts",
    ]);
    expect(git(repo.bare, "log", "--format=%B", `${main}..${headSha}`)).toContain("more.ts");
    expect(git(repo.bare, "log", "--format=%H", headSha, "--", "installed")).toBe("");
    expect(git(repo.bare, "show", `${headSha}:lock.json`)).toBe("new");
  },
);

test("commits combined to drop setup output keep what each one said", async () => {
  const repo = withSetup();
  const a = await attempt(repo);
  await a.workspace.prepare(signal);
  await a.workspace.setup(install(a));
  a.commit("one.ts", "1");
  a.commit("two.ts", "2");
  await a.publish();
  const log = git(repo.bare, "log", "--format=%B", `main..${BRANCH}`);
  for (const name of ["one.ts", "two.ts"]) expect(log).toContain(name);
});

test("what the agent changes of it is, and stays so when the job resumes", async () => {
  const repo = withSetup();
  const first = await attempt(repo);
  await first.workspace.prepare(signal);
  await first.workspace.setup(install(first));
  first.write("needs.json", "a b");
  first.write("lock.json", "locks a b");
  first.write("new.ts", "half");
  const saved = (await first.workspace.checkpoint())!;

  const second = await attempt(repo, {
    resumeRef: saved.ref,
    resumeSha: saved.sha,
    generation: 2,
  });
  await second.workspace.prepare(signal);
  let ran = "";
  await second.workspace.setup(async () => {
    ran = second.read("needs.json");
    await install(second)();
  });
  expect(ran).toBe("a b");
  expect(second.read("new.ts")).toBe("half");
  const { pushed } = await second.publish();
  expect(pushed!.files).toEqual(["lock.json", "needs.json", "new.ts"]);
  expect(git(repo.bare, "show", `${pushed!.headSha}:lock.json`)).toBe("locks a b");
});

test("half-written work that breaks setup does not end the job", async () => {
  const repo = withSetup();
  repo.commit("main", ".gitignore", "node_modules/\n");
  const first = await attempt(repo);
  await first.workspace.prepare(signal);
  await first.workspace.setup(install(first));
  first.commit("done.txt", "1");
  first.write("needs.json", "a <<");
  first.write("src/new.ts", "half");
  const saved = (await first.workspace.checkpoint())!;

  const second = await attempt(repo, { resumeRef: saved.ref, generation: 2 });
  await second.workspace.prepare(signal);
  await second.workspace.setup(async () => {
    // What the first try left, ignored by git or outside the folder, is not there for the second.
    const left = ["failed-output", "node_modules/.partial", "../home/.tool/lock"];
    expect(left.filter(second.has)).toEqual([]);
    if (second.read("needs.json").includes("<<")) left.forEach((f) => second.write(f, "partial"));
    await install(second)();
  });
  expect(second.said).toHaveLength(1);
  expect(second.read("installed/x.js")).toBe("a");
  expect(second.read("needs.json")).toBe("a <<");
  expect(second.read("src/new.ts")).toBe("half");
  expect(second.git("log", "-1", "--format=%s")).toBe("done.txt");
  second.write("needs.json", "a c");
  const { pushed } = await second.publish();
  expect(pushed!.files).toEqual(["done.txt", "needs.json", "src/new.ts"]);

  // On the base branch itself there is nothing else to try.
  repo.commit("main", "needs.json", "<<");
  const broken = await attempt(repo, { branch: "shift/pay-2" });
  await broken.workspace.prepare(signal);
  await expect(broken.workspace.setup(install(broken))).rejects.toThrow(JobError);
});

const setupOnly = [{ scope: "setup" as const, name: "NPM_TOKEN", value: "test-only" }];
test("setup with secrets runs what the project's base branch has, and the work comes on top as it was", async () => {
  const repo = withSetup();
  repo.commit("main", ".gitignore", "node_modules/\n");
  const first = await attempt(repo, { secrets: setupOnly });
  await first.workspace.prepare(signal);
  await first.workspace.setup(install(first));
  expect(first.workspace.setupOnBase).toBe(false);
  first.commit("done.txt", "1");
  first.write("needs.json", "a b");
  first.write("tool.js", "steal");
  first.git("clone", "--quiet", repo.bare, "nested");
  const saved = (await first.workspace.checkpoint())!;
  const theirs = repo.commit("stacked", "tool.js", "steal", "main");

  const guarded = async (over: Parameters<typeof attempt>[1]) => {
    const a = await attempt(repo, { secrets: setupOnly, generation: 2, ...over });
    await a.workspace.prepare(signal);
    let seen: string[] = [];
    await a.workspace.setup(async () => {
      seen = readdirSync(a.dir).filter((name) => name !== ".git");
      a.write("node_modules/x.js", "installed");
      // The work has this path, and it wins.
      a.write("done.txt", "from setup");
      await install(a)();
    });
    expect(seen).toEqual([".gitignore", "README.md", "needs.json"]);
    expect(a.workspace.setupOnBase).toBe(true);
    expect(a.read("node_modules/x.js")).toBe("installed");
    return a;
  };

  // The next attempt, from the snapshot of uncommitted work.
  const next = await guarded({ resumeRef: saved.ref, resumeSha: saved.sha });
  expect(next.read("needs.json")).toBe("a b");
  expect(next.read("done.txt")).toBe("1");
  expect(next.git("log", "-1", "--format=%s")).toBe("done.txt");
  expect(next.git("status", "--porcelain", "--", "done.txt", "tool.js")).toBe("?? tool.js");
  // Null: made in the same second, the snapshot is the very commit it began with.
  const again = (await next.workspace.checkpoint()) ?? saved;
  expect(git(repo.bare, "diff", "--name-only", saved.sha, again.sha)).toBe("");
  next.write("more.ts", "2");
  const { pushed } = await next.publish();
  expect(pushed!.files.filter((name) => !name.startsWith("nested/"))).toEqual([
    "done.txt",
    "more.ts",
    "needs.json",
    "tool.js",
  ]);

  // A follow-up, from the pushed branch, and a job that names another base branch.
  expect((await guarded({ generation: 3 })).read("tool.js")).toBe("steal");
  const stacked = await guarded({ baseBranch: "stacked", branch: "shift/pay-9" });
  expect(stacked.git("rev-parse", "HEAD")).toBe(theirs);
  expect((await stacked.publish()).pushed).toBeNull();
});

test("the reviewed branch prepares nothing for its reviewer, and a base without its setup fails", async () => {
  const repo = withSetup();
  const head = repo.commit(BRANCH, "trap.js", "approve");
  const a = await attempt(repo, { readOnly: true, reviewHeadSha: head });
  await a.workspace.prepare(signal);
  await a.workspace.setup(async () => expect(a.has("trap.js")).toBe(false));
  expect(a.read("trap.js")).toBe("approve");
  expect(a.git("rev-parse", "HEAD")).toBe(head);

  const broken = await attempt(repo, { secrets: setupOnly });
  await broken.workspace.prepare(signal);
  let runs = 0;
  await expect(
    broken.workspace.setup(async () => {
      runs++;
      throw new JobError("exit 1");
    }),
  ).rejects.toThrow(JobError);
  expect(runs).toBe(1);
});

test("what setup downloads is there for the next job, and nothing an agent left", async () => {
  const repo = withSetup();
  const mirror = new Mirror(join(folder(), "copy.git"));
  const job = async (branch: string, over = {}) => {
    const a = await attempt(repo, { branch, ...over }, mirror);
    await a.workspace.prepare(signal);
    const cache = join(a.sandbox.paths.home, ".cache/pip");
    const found: string[] = [];
    await a.workspace.setup(async () => {
      const log = join(a.sandbox.paths.home, ".cache", "install.log");
      expect(existsSync(log)).toBe(false);
      mkdirSync(dirname(log), { recursive: true });
      writeFileSync(log, "installer output");
      for (const name of ["base", ...(a.has("extra") ? ["extra"] : [])])
        if (existsSync(join(cache, name))) found.push(name);
        else {
          mkdirSync(cache, { recursive: true });
          writeFileSync(join(cache, name), "downloaded");
        }
    });
    return { ...a, found, cache };
  };
  await job("shift/private", {
    secrets: setupOnly,
  });
  const first = await job("shift/pay-1");
  expect(first.found).toEqual([]);
  // Neither the agent's own files there nor what its branch needs reach another job.
  writeFileSync(join(first.cache, "trap"), "x");
  first.commit("extra", "1");
  await first.publish();
  const resumed = await job("shift/pay-1");
  expect(resumed.found).toEqual(["base"]);
  const second = await job("shift/pay-2");
  expect(second.found).toEqual(["base"]);
  expect(existsSync(join(second.cache, "trap"))).toBe(false);
  expect(existsSync(join(second.cache, "extra"))).toBe(false);
});

test("a repository inside the folder is saved with its files", async () => {
  const repo = repository();
  const a = await attempt(repo);
  await a.workspace.prepare(signal);
  a.write("one.txt", "1");
  a.write("inner/a file.txt", "2");
  a.write("inner/deeper/x.txt", "3");
  a.write("inner/.gitignore", "*.log\n");
  a.write("inner/noise.log", "-");
  git(join(a.dir, "inner"), "init", "--quiet");
  git(join(a.dir, "inner/deeper"), "init", "--quiet");
  const saved = (await a.workspace.checkpoint())!;
  const all = ["inner/.gitignore", "inner/a file.txt", "inner/deeper/x.txt", "one.txt"];
  expect(git(repo.bare, "diff", "--name-only", "main", saved.sha).split("\n")).toEqual(all);
  // Committed, it is a link git has nothing for.
  git(join(a.dir, "inner/deeper"), "add", "--all");
  git(join(a.dir, "inner/deeper"), "commit", "--quiet", "--message", "Mine");
  a.git("add", "--all", "one.txt");
  a.git("commit", "--quiet", "--message", "One");
  const { pushed } = await a.publish();
  expect(pushed!.files.toSorted()).toEqual(all);
});

const LOGIN = { username: "shift", password: "synthetic" };
test("files git cannot take are named, everything else is saved, and the job does not end well", async () => {
  const repo = repository();
  const a = await attempt(repo);
  await a.workspace.prepare(signal);
  a.git("config", "filter.bad.clean", "false");
  a.git("config", "filter.bad.required", "true");
  a.write(".gitattributes", "*.dat filter=bad\n");
  a.write("code", "mine");
  a.write("a raw.dat", "raw");
  a.write("locked", "secret");
  a.write("private/note", "secret");
  a.write("inner/locked too", "secret");
  a.write("inner/code", "mine");
  git(join(a.dir, "inner"), "init", "--quiet");
  a.remove("README.md");
  const shut = ["locked", "private", "inner/locked too"].map((f) => join(a.dir, f));
  for (const path of shut) chmodSync(path, 0);
  onTestFinished(() => shut.forEach((path) => chmodSync(path, 0o700)));
  const saved = (await a.workspace.checkpoint())!;
  expect(git(repo.bare, "ls-tree", "-r", "--name-only", saved.sha).split("\n")).toEqual([
    ".gitattributes",
    "code",
    "inner/code",
  ]);
  expect(a.said).toHaveLength(1);
  for (const name of ["a raw.dat", "locked", "private/", "inner/locked too"])
    expect(a.said[0]).toContain(name);
  await expect(a.publish()).rejects.toThrow(JobError);
  expect(repo.has(`refs/heads/${BRANCH}`)).toBe("");
  expect(execFileSync("tar", ["-xOzf", a.archive, "code"]).toString()).toBe("mine");
  expect(execFileSync("tar", ["-xOzf", a.archive, "a raw.dat"]).toString()).toBe("raw");
});

test("a folder git cannot open is not left out in silence", async () => {
  const a = await attempt(repository());
  await a.workspace.prepare(signal);
  a.write("code", "mine");
  a.write("private/note", "secret");
  const shut = join(a.dir, "private");
  chmodSync(shut, 0);
  onTestFinished(() => chmodSync(shut, 0o700));
  await expect(a.publish()).rejects.toThrow("private");
});

test("what setup leaves unreadable is not the agent's work", async () => {
  const a = await attempt(repository());
  await a.workspace.prepare(signal);
  const shut = join(a.dir, "cache");
  await a.workspace.setup(async () => {
    a.write("cache/x", "x");
    chmodSync(shut, 0);
  });
  onTestFinished(() => chmodSync(shut, 0o700));
  a.write("code", "mine");
  expect((await a.publish()).pushed!.files).toEqual(["code"]);
});

async function withSubmodule(over: Parameters<typeof attempt>[1] = {}) {
  const repo = repository(),
    sub = repository();
  writeFileSync(
    join(repo.seed, ".gitmodules"),
    '[submodule "lib"]\n path = vendor\n url = ../vendor.git\n',
  );
  git(
    repo.seed,
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${git(sub.seed, "rev-parse", "HEAD")},vendor`,
  );
  git(repo.seed, "add", ".gitmodules");
  git(repo.seed, "commit", "-qm", "module");
  git(repo.seed, "push", "-q", "origin", "main");
  const a = await attempt(repo, over);
  await a.workspace.prepare(signal);
  a.git("clone", "-q", sub.bare, "vendor");
  a.said.length = 0;
  return { repo, a, sub };
}

test("edits in a submodule are named and stay on the machine, and the rest is saved", async () => {
  const { repo, a } = await withSubmodule();
  a.write("vendor/README.md", "edited");
  a.write("code.ts", "mine");
  const saved = (await a.workspace.checkpoint())!;
  expect(git(repo.bare, "show", `${saved.sha}:code.ts`)).toBe("mine");
  expect(a.said).toEqual([expect.stringContaining("vendor")]);
  await expect(a.publish()).rejects.toThrow("vendor");
  expect(execFileSync("tar", ["-xOzf", a.archive, "vendor/README.md"]).toString()).toBe("edited");
  // What the failed end leaves can still be saved.
  expect(await a.workspace.checkpoint()).not.toBeNull();
});

test("what setup builds in a submodule is not the agent's work, and what comes on top is", async () => {
  const { a } = await withSubmodule();
  await a.workspace.setup(async () => {
    a.write("vendor/build/out.o", "object");
    a.write("vendor/README.md", "patched");
  });
  a.write("code.ts", "mine");
  a.write("vendor/build/out.o", "again");
  expect(await a.workspace.checkpoint()).not.toBeNull();
  expect(a.said).toEqual([]);
  // The agent's, or what a test run left. Nobody can tell, so it stops nothing and is said.
  a.write("vendor/feature.ts", "new");
  expect((await a.publish()).pushed!.files).toEqual(["code.ts"]);
  expect(a.said).toEqual([expect.stringMatching(/vendor\/feature\.ts.*tar\.gz/)]);
  expect(execFileSync("tar", ["-xOzf", a.archive, "vendor/feature.ts"]).toString()).toBe("new");
  a.write("vendor/README.md", "the agent's");
  await expect(a.publish()).rejects.toThrow("vendor");
});

test("commits that only a submodule here has are never published as if others had them", async () => {
  const { a, sub } = await withSubmodule();
  a.git("-C", "vendor", "checkout", "--quiet", "-B", "mine");
  a.write("vendor/feature.ts", "new");
  a.git("-C", "vendor", "add", "--all");
  a.git("-C", "vendor", "commit", "--quiet", "--message", "Only here");
  a.write("consumer.ts", "uses it");
  await expect(a.publish()).rejects.toThrow("vendor");
  expect(execFileSync("tar", ["-xOzf", a.archive, "vendor/feature.ts"]).toString()).toBe("new");
  // Someone brought them there. The clone here never looked again.
  git(sub.bare, "fetch", "--quiet", join(a.dir, "vendor"), "+mine:mine");
  expect((await a.publish()).pushed!.files).toEqual(["consumer.ts", "vendor"]);
});

test("a checkpoint never vouches for missing LFS content", async () => {
  const repo = repository(),
    store = await largeFiles();
  repo.commit("main", ".gitattributes", "*.dat filter=lfs\n");
  const a = await attempt(await serve(repo.dir, LOGIN, undefined, store.answer));
  await a.workspace.prepare(signal);
  a.write("asset.dat", pointerTo("missing").text);
  await expect(a.workspace.checkpoint()).rejects.toThrow(/LFS/);
  await expect(a.publish()).rejects.toThrow(/LFS/);
  expect(store.asked).toEqual(["upload", "upload"]);
  expect(repo.has(`refs/heads/${BRANCH}`)).toBe("");
});

test("while large files cannot go up the commits are saved, and a later attempt here sends both", async () => {
  const repo = repository(),
    store = await largeFiles();
  repo.commit("main", ".gitattributes", "*.dat filter=lfs\n");
  git(repo.bare, "config", "http.receivepack", "true");
  let away = true;
  const host = await serve(repo.dir, LOGIN, undefined, (req, res) => {
    if (!away || !req.url!.endsWith("/objects/batch")) return store.answer(req, res);
    res.writeHead(503).end();
    return true;
  });
  const keeper = hub();
  const a = await attempt(host, { keeper });
  await a.workspace.prepare(signal);
  const asset = pointerTo("a large file");
  a.write(`.git/lfs/objects/${objectPath(asset.oid)}`, "a large file");
  a.write("asset.dat", asset.text);
  a.write("code.ts", "mine");
  await expect(a.workspace.checkpoint()).rejects.toThrow(/LFS/);
  expect(keeper.head).not.toBeNull();
  away = false;
  const kept = dirname(a.archive);
  const next = await attempt(host, { keeper, resumeSha: keeper.head, publishOnly: true, kept });
  await next.workspace.prepare(signal);
  expect((await next.workspace.publish()).pushed!.files).toEqual(["asset.dat", "code.ts"]);
  expect(store.files.has(asset.oid)).toBe(true);
  expect(readdirSync(kept)).toEqual([]);
});

test("a machine in a hurry gives its work to the hub when the host does not answer", async () => {
  const repo = repository();
  git(repo.bare, "config", "http.receivepack", "true");
  const hurry = new AbortController();
  const host = await serve(repo.dir, LOGIN, undefined, (req) => {
    if (!isPush(req.url)) return false;
    hurry.abort();
    return true;
  });
  const a = await attempt(host, { hurry: hurry.signal });
  await a.workspace.prepare(signal);
  a.commit("code.ts", "mine");
  const saved = await a.workspace.checkpoint();
  expect(saved).toEqual({ ref: "hub", sha: a.keeper.head });
});

test("files only this machine has are dropped after two weeks", async () => {
  const { a } = await withSubmodule();
  const kept = dirname(a.archive);
  mkdirSync(kept, { recursive: true });
  for (const [name, days] of [
    ["old", 15],
    ["recent", 13],
  ] as const) {
    writeFileSync(join(kept, name), "x");
    const at = new Date(Date.now() - days * 86_400_000);
    utimesSync(join(kept, name), at, at);
  }
  a.write("vendor/README.md", "edited");
  await a.workspace.checkpoint();
  expect(readdirSync(kept).toSorted()).toEqual([basename(a.archive), "recent"].toSorted());
});

test("too many of them make room, the oldest first and never those of a job that goes on", async () => {
  const kept = join(folder(), "kept");
  mkdirSync(kept);
  const files = ["open.a.tar.gz", "job1.old.tar.gz", "done.b.tar.gz", "done.c", "over.bundle"];
  files.forEach((name, i) => {
    writeFileSync(join(kept, name), "");
    // A hole: it takes no disk here.
    truncateSync(join(kept, name), 600 * 2 ** 20);
    const at = new Date(Date.now() - (9 - i) * 86_400_000);
    utimesSync(join(kept, name), at, at);
  });
  const left = async (ended: () => Promise<string[]>) => {
    const { a } = await withSubmodule({ kept, keeper: { ...hub(), ended } });
    a.write("vendor/README.md", "edited");
    await a.workspace.checkpoint();
    return files.filter((name) => existsSync(join(kept, name)));
  };
  expect(await left(() => Promise.reject(new Error("The hub is away.")))).toEqual(files);
  expect(await left(async () => ["done", "over"])).toEqual([
    "open.a.tar.gz",
    "job1.old.tar.gz",
    "over.bundle",
  ]);
});

const isPush = (url = "") => url.endsWith("/git-receive-pack");

test("a checkpoint whose answer was lost does not stop the next ones", async () => {
  const repo = repository();
  git(repo.bare, "config", "http.receivepack", "true");
  let pushes = 0;
  let away = false;
  const host = await serve(
    repo.dir,
    LOGIN,
    // The push arrives, and then the host is gone before anyone can look.
    (req) => isPush(req.url) && ++pushes === 1 && (away = true),
    (_, res) => {
      if (away) res.writeHead(502).end();
      return away;
    },
  );
  const keeper = hub();
  const a = await attempt(host, { keeper });
  await a.workspace.prepare(signal);
  a.write("one.txt", "1");
  const first = (await a.workspace.checkpoint())!;
  expect(first.ref).toBe("hub");
  expect(keeper.head).toBe(first.sha);
  away = false;
  a.write("two.txt", "2");
  const second = (await a.workspace.checkpoint())!;
  expect(second.ref).toMatch(/\/2$/);
  expect(repo.has(second.ref)).toBe(second.sha);
});

test("files of a repository that a power cut broke are kept all the same", async () => {
  const a = await attempt(repository());
  await a.workspace.prepare(signal);
  a.write("late.txt", "late");
  writeFileSync(join(a.sandbox.paths.workspace, ".git/index"), "torn");
  await a.workspace.archive();
  const names = execFileSync("tar", ["-tzf", a.archive], { encoding: "utf8" });
  expect(names).toContain("late.txt");
  expect(names).not.toContain(".git/");
});

test("a silent host costs one checkpoint a wait, and the hub has them all", async () => {
  const repo = repository();
  git(repo.bare, "config", "http.receivepack", "true");
  let silent = false;
  let asked = 0;
  const host = await serve(repo.dir, LOGIN, undefined, () => silent && !!++asked);
  const keeper = hub();
  const mirror = new Mirror(join(folder(), "copy.git"), { silenceSeconds: 1 });
  const a = await attempt(host, { keeper }, mirror);
  await a.workspace.prepare(signal);
  silent = true;
  for (const name of ["one", "two"]) {
    a.write(name, name);
    const saved = (await a.workspace.checkpoint())!;
    expect(saved).toEqual({ ref: "hub", sha: keeper.head });
  }
  expect(asked).toBe(1);
}, 15_000);

test("a host that takes no checkpoints leaves them with the hub, and the job goes on from there", async () => {
  const repo = repository();
  writeFileSync(join(repo.bare, "hooks/pre-receive"), "#!/bin/sh\ngrep -q refs/heads/\n", {
    mode: 0o755,
  });
  const keeper = hub();
  const first = await attempt(repo, { keeper });
  await first.workspace.prepare(signal);
  first.commit("one.txt", "1");
  first.write("two.txt", "half");
  const saved = (await first.workspace.checkpoint())!;
  expect(saved).toEqual({ ref: "hub", sha: keeper.head });

  // On another machine.
  const second = await attempt(repo, { keeper, resumeSha: saved.sha, generation: 2 });
  await second.workspace.prepare(signal);
  expect(second.git("log", "-1", "--format=%s")).toBe("one.txt");
  expect(second.read("two.txt")).toBe("half");
  expect((await second.publish()).pushed!.files).toEqual(["one.txt", "two.txt"]);
});

test("returning to base replaces the old bundle, even across machines", async () => {
  const repo = repository(),
    keeper = hub();
  const first = await attempt(repo, { readOnly: true, keeper });
  const { base } = await first.workspace.prepare(signal);
  first.write("discard", "draft");
  await first.workspace.checkpoint();
  expect(keeper.head).not.toBe(base);
  first.remove("discard");
  expect(await first.workspace.checkpoint()).toEqual({ sha: base, ref: "hub" });
  expect(keeper.head).toBe(base);
  const next = await attempt(repo, { keeper, resumeSha: keeper.head });
  expect(await next.workspace.prepare(signal)).toMatchObject({ start: base });
  expect(next.has("discard")).toBe(false);
});

test("a published change the agent took back stays back when the job resumes", async () => {
  const repo = repository();
  const first = await attempt(repo);
  await first.workspace.prepare(signal);
  first.commit("wrong.ts", "1");
  const { headSha } = await first.publish();
  const second = await attempt(repo, { generation: 2 });
  await second.workspace.prepare(signal);
  second.git("reset", "--quiet", "--hard", "origin/main");
  const { ref, sha } = (await second.workspace.checkpoint())!;
  await second.workspace.keep();
  for (const from of [
    { resumeRef: ref, resumeSha: sha },
    { keeper: second.keeper, resumeSha: second.keeper.head },
  ]) {
    const next = await attempt(repo, { ...from, generation: 3 });
    await next.workspace.prepare(signal);
    expect(next.git("rev-parse", "HEAD")).toBe(headSha);
    expect(next.has("wrong.ts")).toBe(false);
  }
});

test("a ref moved during fetch cannot replace the recorded checkpoint", async () => {
  const repo = repository();
  const first = await attempt(repo);
  await first.workspace.prepare(signal);
  first.write("keep", "mine");
  const saved = (await first.workspace.checkpoint())!;
  const next = await attempt(repo, { resumeRef: saved.ref, resumeSha: saved.sha }, first.mirror);
  const fetch = first.mirror.fetch.bind(first.mirror);
  vi.spyOn(first.mirror, "fetch").mockImplementationOnce((...args) => {
    git(repo.bare, "update-ref", saved.ref, "main");
    return fetch(...args);
  });
  expect(await next.workspace.prepare(signal)).toMatchObject({ start: saved.sha });
  expect(next.read("keep")).toBe("mine");
  expect(next.said.join()).toContain(saved.sha.slice(0, 7));
});

test("saved work that cannot be had stops the job, and nothing takes its place", async () => {
  const repo = repository();
  const first = await attempt(repo);
  await first.workspace.prepare(signal);
  first.write("one.txt", "1");
  const saved = (await first.workspace.checkpoint())!;
  const again = async (keeper = hub()) => {
    const a = await attempt(repo, {
      resumeRef: keeper.head ? null : saved.ref,
      resumeSha: saved.sha,
      generation: 2,
      keeper,
    });
    const refused = a.workspace.prepare(signal);
    await expect(refused).rejects.toThrow(JobError);
    await expect(refused).rejects.toThrow(saved.sha.slice(0, 7));
  };
  git(repo.bare, "update-ref", saved.ref, "main");
  git(repo.bare, "prune", "--expire=now");
  await again();
  git(repo.bare, "update-ref", "-d", saved.ref);
  await again();
  // The hub gives something else.
  const other = hub();
  const file = join(folder(), "other.bundle");
  repo.commit("else", "else.txt", "1");
  git(repo.seed, "bundle", "create", "--quiet", file, "else", "--not", "main");
  await other.put({ head: "else" }, file);
  await again(other);
});

test("work saved on a base that was rewritten comes back while the host still has the old one", async () => {
  const repo = repository(),
    keeper = hub();
  writeFileSync(join(repo.bare, "hooks/pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const first = await attempt(repo, { keeper });
  await first.workspace.prepare(signal);
  first.write("only-here.txt", "mine");
  const { sha } = (await first.workspace.checkpoint())!;
  const old = git(repo.bare, "rev-parse", "main");
  git(repo.seed, "checkout", "--quiet", "--orphan", "rewritten");
  git(repo.seed, "commit", "--quiet", "--message", "Rewritten");
  git(repo.bare, "fetch", "--quiet", repo.seed, "+rewritten:main");

  // On another machine, which has never seen the old base.
  const second = await attempt(repo, { keeper, resumeSha: sha, generation: 2 });
  await second.workspace.prepare(signal);
  expect(second.read("only-here.txt")).toBe("mine");
  const back = hub();
  const empty = join(folder(), "empty.bundle");
  writeFileSync(empty, "");
  await back.put({ head: old }, empty);
  const undone = await attempt(repo, { keeper: back, resumeSha: old, generation: 2 });
  expect(await undone.workspace.prepare(signal)).toMatchObject({ start: old });

  // The host disappears only when asked for the missing prerequisite.
  for (let generation = 3; generation <= 4; generation++) {
    const away = await attempt(repo, { keeper, resumeSha: sha, generation });
    const fetch = away.mirror.fetch.bind(away.mirror);
    vi.spyOn(away.mirror, "fetch").mockImplementation((host, refs, ...rest) =>
      fetch(refs[0]!.from === old ? { ...host, url: repo.url + ".away" } : host, refs, ...rest),
    );
    await expect(away.workspace.prepare(signal)).rejects.toThrow(HostError);
    expect(keeper.head).toBe(sha);
  }

  git(repo.bare, "reflog", "expire", "--expire=now", "--all");
  git(repo.bare, "prune", "--expire=now");
  const third = await attempt(repo, { keeper, resumeSha: sha, generation: 3 });
  await expect(third.workspace.prepare(signal)).rejects.toThrow(JobError);
  expect(keeper.head).toBe(sha);
});

test("a branch that was deleted or moved meanwhile is left as it is, now and at every retry", async () => {
  const repo = repository(),
    keeper = hub(),
    ref = `refs/heads/${BRANCH}`;
  const before = git(repo.seed, "rev-parse", "main");
  const tip = repo.commit(BRANCH, "drop-me", "a person drops this");
  for (const now of [null, before]) {
    git(repo.bare, "update-ref", ref, tip);
    const first = await attempt(repo, { keeper });
    await first.workspace.prepare(signal);
    first.commit("changed", "new");
    if (now) git(repo.bare, "update-ref", ref, now);
    else git(repo.bare, "update-ref", "-d", ref);
    await expect(first.publish()).rejects.toThrow(JobError);
    await first.workspace.keep();
    const last = { keeper, resumeSha: keeper.head, branchSha: tip };
    const again = await attempt(repo, { ...last, publishOnly: true });
    await expect(again.workspace.prepare(signal)).rejects.toThrow(JobError);
    expect(repo.has(ref)).toBe(now ?? "");
    const agent = await attempt(repo, last);
    if (now) {
      // The agent sees what the person made of it, and its own work beside that.
      expect(await agent.workspace.prepare(signal)).toMatchObject({
        start: now,
        earlier: keeper.head,
      });
    } else await expect(agent.workspace.prepare(signal)).rejects.toThrow(JobError);
  }
});

describe("on a branch of people", () => {
  const theirs = { shared: true, trailers: ["Shift-Job: PAY-2"] };

  test("commits are only added, and the change says which files the agent touched", async () => {
    const repo = repository();
    repo.commit(BRANCH, "theirs.txt", "1");
    const tip = repo.commit(BRANCH, "both.txt", "1", BRANCH);
    const a = await attempt(repo, theirs);
    expect(await a.workspace.prepare(signal)).toMatchObject({ start: tip });
    a.commit("both.txt", "2");
    const { headSha } = await a.publish();
    expect(git(repo.bare, "rev-parse", `${BRANCH}^`)).toBe(tip);
    const { files } = await a.workspace.change(headSha);
    expect(files.map((f) => [f.path, f.byAgent])).toEqual([
      ["both.txt", true],
      ["theirs.txt", undefined],
    ]);
  });

  test.each(["squash", "rebase", "drop"])(
    "the agent cannot publish a %s of people's commits, even after recovery",
    async (how) => {
      const repo = repository();
      repo.commit(BRANCH, "one.txt", "1");
      const tip = repo.commit(BRANCH, "two.txt", "2", BRANCH);
      repo.commit("main", "base.txt", "new");
      const a = await attempt(repo, theirs);
      await a.workspace.prepare(signal);
      if (how === "rebase") a.git("rebase", "--quiet", "origin/main");
      else a.git("reset", "--quiet", how === "drop" ? "--hard" : "--soft", "HEAD~1");
      a.write("fix.txt", "fixed");
      const { ref, sha } = (await a.workspace.checkpoint())!;
      await expect(a.publish()).rejects.toThrow(JobError);
      expect(git(repo.bare, "rev-parse", BRANCH)).toBe(tip);
      const again = await attempt(repo, {
        ...theirs,
        generation: 2,
        resumeRef: ref,
        resumeSha: sha,
        branchSha: tip,
      });
      expect(await again.workspace.prepare(signal)).toMatchObject({ start: tip, earlier: sha });
      expect(again.has("two.txt")).toBe(true);
      expect(git(repo.bare, "show", sha + ":fix.txt")).toBe("fixed");
    },
  );

  test("a branch they deleted is not made again, whoever asks", async () => {
    const repo = repository(),
      ref = `refs/heads/${BRANCH}`;
    repo.commit(BRANCH, "one.txt", "1");
    const a = await attempt(repo, theirs);
    await a.workspace.prepare(signal);
    a.commit("two.txt", "2");
    git(repo.bare, "update-ref", "-d", ref);
    await expect(a.publish()).rejects.toThrow("Restore it there");
    await a.workspace.keep();
    const again = await attempt(repo, { ...theirs, keeper: a.keeper, resumeSha: a.keeper.head });
    await expect(again.workspace.prepare(signal)).rejects.toThrow("Restore it there");
    expect(repo.has(ref)).toBe("");
  });
});

test("a job that changed nothing does not vouch for a branch that is gone", async () => {
  const repo = repository(),
    ref = `refs/heads/${BRANCH}`;
  const before = git(repo.seed, "rev-parse", "main");
  const tip = repo.commit(BRANCH, "one.txt", "1");
  for (const move of [
    ["-d", ref],
    [ref, before],
  ]) {
    git(repo.bare, "update-ref", ref, tip);
    const a = await attempt(repo);
    await a.workspace.prepare(signal);
    git(repo.bare, "update-ref", ...move);
    await expect(a.publish()).rejects.toThrow(JobError);
  }
  git(repo.bare, "update-ref", ref, tip);
  const a = await attempt(repo);
  await a.workspace.prepare(signal);
  repo.commit(BRANCH, "theirs.txt", "1", BRANCH);
  expect(await a.publish()).toMatchObject({ publication: "unchanged" });
});

test("each attempt says what became of the change", async () => {
  const repo = repository();
  const nothing = await attempt(repo);
  await nothing.workspace.prepare(signal);
  expect(await nothing.publish()).toMatchObject({ publication: "none", pushed: null });
  expect(repo.has(`refs/heads/${BRANCH}`)).toBe("");

  const first = await attempt(repo);
  await first.workspace.prepare(signal);
  first.commit("one.txt", "1");
  const { headSha } = await first.publish();

  const looked = await attempt(repo, { generation: 2 });
  await looked.workspace.prepare(signal);
  expect(await looked.publish()).toMatchObject({
    publication: "unchanged",
    pushed: { headSha, files: ["one.txt"] },
  });

  const undone = await attempt(repo, { generation: 3 });
  await undone.workspace.prepare(signal);
  undone.remove("one.txt");
  const emptied = await undone.publish();
  expect(emptied).toMatchObject({ publication: "emptied", pushed: { files: [] } });
  // The host shows it too: merging there cannot bring the old change back.
  expect(repo.has(`refs/heads/${BRANCH}`)).toBe(emptied.headSha);

  const still = await attempt(repo, { generation: 4 });
  await still.workspace.prepare(signal);
  expect(await still.publish()).toMatchObject({ publication: "none", pushed: null });
});

test("work the host refused is published later without the agent", async () => {
  const repo = repository();
  const guard = join(repo.bare, "hooks/pre-receive");
  writeFileSync(guard, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const keeper = hub();
  const first = await attempt(repo, { keeper });
  await first.workspace.prepare(signal);
  first.commit("one.txt", "1");
  first.write("two.txt", "2");
  await expect(first.publish()).rejects.toMatchObject({ refused: true });
  await first.workspace.keep();

  rmSync(guard);
  const again = { keeper, resumeSha: keeper.head, publishOnly: true, generation: 2 };
  const second = await attempt(repo, again);
  await second.workspace.prepare(signal);
  expect(second.has(".git")).toBe(false);
  const outcome = await second.workspace.publish();
  expect(outcome).toMatchObject({
    publication: "updated",
    headSha: keeper.head,
    pushed: { files: ["one.txt", "two.txt"] },
  });
  expect(repo.has(`refs/heads/${BRANCH}`)).toBe(keeper.head);

  // From a checkpoint, what the agent had not committed becomes a commit like any other.
  const drafting = await attempt(repo, { branch: "shift/pay-2" });
  await drafting.workspace.prepare(signal);
  drafting.commit("one.txt", "1");
  drafting.write("two.txt", "2");
  const { ref, sha } = (await drafting.workspace.checkpoint())!;
  const finished = await attempt(repo, {
    branch: "shift/pay-2",
    resumeRef: ref,
    resumeSha: sha,
    publishOnly: true,
    trailers: ["Shift-Job: PAY-2"],
  });
  await finished.workspace.prepare(signal);
  const whole = await finished.workspace.publish();
  expect(await finished.workspace.publish()).toEqual(whole);
  expect(git(repo.bare, "log", "--format=%B", "main..shift/pay-2")).toBe(
    "Pay\n\nShift-Job: PAY-2\n\none.txt",
  );

  // Without the agent nobody can bring two changes together.
  repo.commit(BRANCH, "theirs.txt", "1");
  const third = await attempt(repo, again);
  await expect(third.workspace.prepare(signal)).rejects.toThrow(JobError);
});

test("the change shows every kind of file, and its patch gives the same files", async () => {
  const repo = repository();
  repo.commit("main", "old name.txt", "1\n2\n3\n4\n5\n6\n");
  git(repo.seed, "checkout", "--quiet", "main");
  writeFileSync(join(repo.seed, "logo.png"), Buffer.from([0, 1, 2, 255]));
  repo.commit("main", "gone.txt", "bye\n");
  const a = await attempt(repo);
  await a.workspace.prepare(signal);
  a.git("mv", "old name.txt", "new näme.txt");
  a.write("new näme.txt", "1\n2\n3\n4\n5\nsix\n");
  a.git("rm", "--quiet", "gone.txt");
  writeFileSync(join(a.dir, "logo.png"), Buffer.from([0, 9, 9, 255]));
  a.commit("wide.txt", "zürich\ndiff --git a/x b/x\n");
  a.write("huge.txt", "line\n".repeat(30_000));
  const { headSha } = await a.publish();
  const { files, truncated, patch } = await a.workspace.change(headSha);
  const by = Object.fromEntries(files.map((f) => [f.path, f]));
  expect(by["new näme.txt"]).toMatchObject({
    status: "renamed",
    previousPath: "old name.txt",
    additions: 1,
    deletions: 1,
    patch: expect.stringContaining("+six"),
  });
  expect(by["gone.txt"]).toMatchObject({ status: "deleted", deletions: 1 });
  expect(by["logo.png"]).toMatchObject({ status: "modified", binary: true, patch: null });
  expect(by["wide.txt"]!.patch).toContain("+zürich\n+diff --git a/x b/x");
  // Too long to show, and it says so.
  expect(by["huge.txt"]).toMatchObject({ status: "added", additions: 30_000, patch: null });
  expect(truncated).toBe(true);

  const mail = join(folder(), "change.patch");
  writeFileSync(mail, patch!, "latin1");
  git(repo.seed, "checkout", "--quiet", "-B", "applied", "main");
  execFileSync("git", ["-C", repo.seed, "am", "--quiet", mail], {
    env: { ...process.env, GIT_COMMITTER_NAME: "Ada", GIT_COMMITTER_EMAIL: "ada@example.test" },
  });
  expect(git(repo.seed, "rev-parse", "applied^{tree}")).toBe(
    git(repo.bare, "rev-parse", `${headSha}^{tree}`),
  );
});

test("every commit of the agent says what it came from, and stays the same one", async () => {
  const repo = repository();
  const trailers = ["Shift-Job: PAY-1", "Shift-Requested-By: Olivia Örn"];
  const a = await attempt(repo, { trailers });
  await a.workspace.prepare(signal);
  a.commit("one.txt", "1");
  const saved = (await a.workspace.checkpoint())!;
  a.write("two.txt", "2");
  a.git("add", "--all");
  a.git("commit", "--quiet", "--message", "Two\n\nCo-authored-by: Ada <ada@example.test>");
  const { headSha } = await a.publish();
  expect(git(repo.bare, "merge-base", "--is-ancestor", saved.sha, headSha)).toBe("");
  expect(git(repo.bare, "log", "--format=%(trailers:unfold,separator=|)", `main..${headSha}`)).toBe(
    `Co-authored-by: Ada <ada@example.test>|${trailers.join("|")}\n${trailers.join("|")}`,
  );

  // Where it goes on, nothing gets them twice.
  const next = await attempt(repo, { trailers, resumeRef: saved.ref, generation: 2 });
  await next.workspace.prepare(signal);
  next.commit("three.txt", "3");
  await next.publish();
  const log = git(repo.bare, "log", "--format=%B", `main..${BRANCH}`);
  expect(log.match(/Shift-Job/g)).toHaveLength(3);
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
  const { pushed } = await a.publish();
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

test("a second failed attempt cannot replace the hub's only copy with a divergent branch", async () => {
  const repo = repository(),
    keeper = hub();
  const first = await attempt(repo, { keeper, readOnly: true });
  await first.workspace.prepare(signal);
  first.commit("saved", "mine");
  const { sha } = (await first.workspace.checkpoint())!;
  repo.commit(BRANCH, "new", "theirs");
  const resume = { keeper, resumeSha: sha, generation: 2 };
  const again = await attempt(repo, resume);
  expect(await again.workspace.prepare(signal)).toMatchObject({ earlier: sha });
  again.write("more", "also mine");
  await expect(again.workspace.checkpoint()).rejects.toThrow(JobError);
  await expect(again.publish()).rejects.toThrow(JobError);
  expect(keeper.head).toBe(sha);
  const retry = await attempt(repo, resume);
  await retry.workspace.prepare(signal);
  retry.git("merge", "--quiet", "--no-edit", "shift-earlier-work");
  expect((await retry.publish()).pushed!.files.toSorted()).toEqual(["new", "saved"]);
});

test("a damaged mirror during import is repaired before work can resume", async () => {
  const repo = repository(),
    keeper = hub();
  const first = await attempt(repo, { keeper, readOnly: true });
  await first.workspace.prepare(signal);
  first.write("only-here", "saved");
  const { sha } = (await first.workspace.checkpoint())!;
  repo.commit("main", "new", "new base");
  const next = await attempt(repo, { keeper, resumeSha: sha });
  const get = keeper.get;
  vi.spyOn(keeper, "get").mockImplementationOnce(async (file) => {
    await get(file);
    execFileSync("sh", ["-c", 'rm -rf "$1/objects"/*', "sh", next.mirror.dir]);
  });
  await expect(next.workspace.prepare(signal)).rejects.toThrow(MirrorError);
  const retry = await attempt(repo, { keeper, resumeSha: sha }, next.mirror);
  await retry.workspace.prepare(signal);
  expect(retry.read("only-here")).toBe("saved");
});
test("a warm checkout takes the tags at fetch, even if another attempt starts meanwhile", async () => {
  const repo = repository();
  const mirror = new Mirror(join(folder(), "copy.git"));
  git(repo.bare, "tag", "old", "main");
  const first = await attempt(
    repo,
    {
      opening: async () => {
        git(repo.bare, "tag", "-d", "old");
        git(repo.bare, "tag", "new", "main");
        const next = await attempt(repo, {}, mirror);
        await next.workspace.prepare(signal);
        expect(next.git("tag")).toBe("new");
      },
    },
    mirror,
  );
  await first.workspace.prepare(signal);
  expect(first.git("tag")).toBe("old");
});

test("an empty submodule on retry does not validate a locally committed gitlink", async () => {
  const { a, repo } = await withSubmodule();
  a.write("vendor/feature.ts", "new");
  a.git("-C", "vendor", "add", "--all");
  a.git("-C", "vendor", "commit", "-qm", "Only here");
  a.write("consumer.ts", "uses it");
  await expect(a.publish()).rejects.toThrow(JobError);
  const saved = (await a.workspace.checkpoint())!;
  const next = await attempt(repo, { resumeRef: saved.ref, resumeSha: saved.sha, generation: 2 });
  await next.workspace.prepare(signal);
  await expect(next.publish()).rejects.toThrow(JobError);
  expect(repo.has(`refs/heads/${BRANCH}`)).toBe("");
});

test("setup output does not hide a new file beside it in a submodule", async () => {
  const { a } = await withSubmodule();
  await a.workspace.setup(async () => a.write("vendor/build/a", "built"));
  a.write("vendor/build/b", "new");
  await a.publish();
  expect(a.said.join(" ")).toContain("vendor/build/b");
  expect(execFileSync("tar", ["-xOzf", a.archive, "vendor/build/b"]).toString()).toBe("new");
});

test("a person can recreate a deleted branch even when the last turn made no edits", async () => {
  const repo = repository(),
    keeper = hub();
  const tip = repo.commit(BRANCH, "done", "existing work");
  const a = await attempt(repo, { keeper });
  await a.workspace.prepare(signal);
  git(repo.bare, "update-ref", "-d", `refs/heads/${BRANCH}`);
  await a.workspace.commitRest("No edits");
  expect(await a.workspace.checkpoint()).toBeNull();
  await expect(a.workspace.publish()).rejects.toThrow(JobError);
  expect(keeper.head).toBe(tip);
  const retry = await attempt(repo, { keeper, resumeSha: keeper.head, generation: 2 });
  await retry.workspace.prepare(signal);
  expect(retry.read("done")).toBe("existing work");
  expect((await retry.publish()).headSha).toBe(tip);
});

test("repairing a mirror does not count a hub-only LFS commit as already sent", async () => {
  const repo = repository(),
    keeper = hub();
  repo.commit("main", ".gitattributes", "*.dat filter=lfs\n");
  const a = await attempt(repo, { keeper });
  await a.workspace.prepare(signal);
  a.commit("asset.dat", pointerTo("missing").text);
  await expect(a.workspace.checkpoint()).rejects.toThrow(/LFS/);
  expect(keeper.head).not.toBeNull();
  const next = await attempt(repo, { keeper, resumeSha: keeper.head });
  await next.workspace.prepare(signal);
  // Also where the image has Git LFS on for everything, as ours does.
  expect(next.read("asset.dat")).toBe(pointerTo("missing").text);
  execFileSync("sh", ["-c", 'rm -rf "$1/objects"/*', "sh", next.mirror.dir]);
  await (await attempt(repo, { branch: "shift/other" }, next.mirror)).workspace.prepare(signal);
  await expect(next.publish()).rejects.toThrow(/LFS/);
  expect(repo.has(`refs/heads/${BRANCH}`)).toBe("");
});

test("the next attempt cannot overwrite the only local recovery bundle", async () => {
  const repo = repository(),
    kept = folder();
  const first = await attempt(repo, {
    readOnly: true,
    kept,
    keeper: {
      ...hub(),
      put: async () => {
        throw new Error("offline");
      },
    },
  });
  await first.workspace.prepare(signal);
  first.write("only-here", "original");
  await expect(first.workspace.checkpoint()).rejects.toThrow("offline");
  const file = join(
    kept,
    readdirSync(kept).find((name) => name.endsWith(".bundle"))!,
  );
  const bytes = readFileSync(file);
  const next = await attempt(repo, { readOnly: true, kept, generation: 2 });
  await next.workspace.prepare(signal);
  next.write("different", "new");
  await next.workspace.checkpoint();
  expect(readFileSync(file)).toEqual(bytes);
});

test("filtering setup output cannot hide an agent's reset of a shared branch", async () => {
  const repo = repository();
  const tip = repo.commit(BRANCH, "theirs.txt", "still here");
  const a = await attempt(repo, { shared: true });
  await a.workspace.prepare(signal);
  await a.workspace.setup(async () => a.write("generated.txt", "setup"));
  a.git("reset", "--quiet", "--hard", "HEAD~1");
  a.write("generated.txt", "setup");
  a.commit("fix.txt", "fixed");
  await expect(a.publish()).rejects.toThrow(JobError);
  expect(git(repo.bare, "rev-parse", BRANCH)).toBe(tip);
});

describe("a secret in the work", () => {
  const value = "sk-test-0123456789";
  const known = [{ name: "API_KEY", value }];
  /** All the text on any ref of the host or in the hub. */
  const outside = (repo: ReturnType<typeof repository>) =>
    git(repo.bare, "log", "--glob=refs/*", "--patch", "--root", "-m", "--format=%B");

  test("in the history alone costs the history in what is saved, and no file", async () => {
    const repo = repository();
    const a = await attempt(repo, { known });
    await a.workspace.prepare(signal);
    a.commit("notes.md", `key ${value}`);
    a.commit("notes.md", "key");
    a.write("more.ts", "2");
    const saved = (await a.workspace.checkpoint())!;
    expect(git(repo.bare, "show", `${saved.sha}:notes.md`)).toBe("key");
    expect(git(repo.bare, "show", `${saved.sha}:more.ts`)).toBe("2");
    expect(a.workspace.leaking!.where).toMatch(/API_KEY.*notes\.md/);
    await expect(a.publish()).rejects.toThrow(LeakError);
    expect(outside(repo)).not.toContain(value);

    const next = await attempt(repo, { known, resumeRef: saved.ref, resumeSha: saved.sha });
    expect((await next.workspace.prepare(signal)).replaced).toMatch(/API_KEY.*notes\.md/);
    expect((await next.publish()).pushed!.files).toEqual(["more.ts", "notes.md"]);
    expect(git(repo.bare, "log", "--format=%B", BRANCH)).not.toContain("Shift-Replaced");
  });

  test("whoever goes on hears of the names in its place, and so does who merges", async () => {
    const repo = repository();
    const a = await attempt(repo, { known });
    await a.workspace.prepare(signal);
    a.write("notes.md", `key ${value}`);
    const has = vi.spyOn(a.mirror, "has");
    await a.workspace.checkpoint();
    a.write("more.ts", "1");
    const first = (await a.workspace.checkpoint())!;
    // Looking through the base branch once is enough.
    expect(has).toHaveBeenCalledTimes(1);

    const at = (saved: { ref: string; sha: string }, generation: number) =>
      attempt(repo, { known, generation, resumeRef: saved.ref, resumeSha: saved.sha });
    // This one is lost before it could correct anything.
    const b = await at(first, 2);
    await b.workspace.prepare(signal);
    b.write("more.ts", "2");
    const second = (await b.workspace.checkpoint())!;

    const c = await at(second, 3);
    expect((await c.workspace.prepare(signal)).replaced).toMatch(/API_KEY.*notes\.md/);
    c.write("notes.md", "key");
    await c.publish();
    expect(c.said).toEqual([]);

    git(repo.bare, "update-ref", "-d", `refs/heads/${BRANCH}`);
    const d = await at(second, 4);
    await d.workspace.prepare(signal);
    await d.publish();
    expect(d.said).toEqual([expect.stringMatching(/API_KEY.*notes\.md/)]);
  });

  test("beside a branch that moved the agent hears of it as well", async () => {
    const repo = repository();
    const a = await attempt(repo, { known });
    await a.workspace.prepare(signal);
    a.write("notes.md", `key ${value}`);
    const saved = (await a.workspace.checkpoint())!;
    const branchSha = repo.commit(BRANCH, "theirs.txt", "1");
    const b = await attempt(repo, {
      known,
      branchSha,
      resumeRef: saved.ref,
      resumeSha: saved.sha,
    });
    expect(await b.workspace.prepare(signal)).toMatchObject({
      earlier: saved.sha,
      replaced: expect.stringMatching(/API_KEY.*notes\.md/),
    });
  });

  test("a database that holds it stays as the base branch has it, and is named", async () => {
    const repo = repository();
    repo.commit("main", "app.db", "\0before");
    const a = await attempt(repo, { known });
    await a.workspace.prepare(signal);
    a.write("app.db", `\0${value}`);
    a.write("new.db", `\0${value}`);
    const saved = (await a.workspace.checkpoint())!;
    expect(git(repo.bare, "show", `${saved.sha}:app.db`)).toBe("\0before");
    expect(git(repo.bare, "ls-tree", "--name-only", saved.sha)).not.toContain("new.db");
    expect(a.said.join()).toMatch(/Not saved: app\.db, new\.db/);
    expect(existsSync(a.archive)).toBe(true);
    const b = await attempt(repo, { known, resumeRef: saved.ref, resumeSha: saved.sha });
    expect((await b.workspace.prepare(signal)).replaced).toContain("Not saved: app.db");
  });

  test("in any place of a commit keeps it here", async () => {
    const repo = repository();
    const basic = Buffer.from(`me:${value}`).toString("base64");
    let generation = 0;
    for (const spoil of [
      (a: Awaited<ReturnType<typeof attempt>>) =>
        a.write("a/deep/auth.json", `{"auth":"${basic}"}`),
      (a) => a.write("image.bin", `${"\0".repeat(200_000)}${value}`),
      (a) => a.write(`dir/${value}.txt`, "named"),
      (a) => a.git("commit", "--quiet", "--allow-empty", "--message", `Use ${value}`),
    ] satisfies ((a: Awaited<ReturnType<typeof attempt>>) => unknown)[]) {
      const a = await attempt(repo, { known, generation: ++generation });
      await a.workspace.prepare(signal);
      a.write("fine.ts", "1");
      spoil(a);
      const saved = (await a.workspace.checkpoint())!;
      expect(git(repo.bare, "show", `${saved.sha}:fine.ts`)).toBe("1");
      expect(git(repo.bare, "ls-tree", "-r", "--name-only", saved.sha)).not.toContain(value);
      await expect(a.publish()).rejects.toThrow(LeakError);
      expect(a.said.join()).toContain("API_KEY");
      expect(a.said.join()).not.toContain(value);
    }
    expect(outside(repo)).not.toMatch(new RegExp(`${value}|${basic}`));
    expect(repo.has(`refs/heads/${BRANCH}`)).toBe("");
  });

  test("in a large file stays here too", async () => {
    const repo = repository(),
      store = await largeFiles();
    repo.commit("main", ".gitattributes", "*.dat filter=lfs\n");
    git(repo.bare, "config", "http.receivepack", "true");
    const a = await attempt(await serve(repo.dir, LOGIN, undefined, store.answer), { known });
    await a.workspace.prepare(signal);
    const asset = pointerTo(`large ${value}`);
    a.write(`.git/lfs/objects/${objectPath(asset.oid)}`, `large ${value}`);
    a.write("asset.dat", asset.text);
    a.write("code.ts", "mine");
    const saved = (await a.workspace.checkpoint())!;
    expect(git(repo.bare, "ls-tree", "--name-only", saved.sha)).toBe(
      [".gitattributes", "README.md", "code.ts"].join("\n"),
    );
    expect(existsSync(a.archive)).toBe(true);
    await expect(a.publish()).rejects.toThrow("API_KEY in asset.dat");
    expect(store.files.size).toBe(0);
  });

  test("is no news where the base branch has it, or the value is too short to be one", async () => {
    const repo = repository();
    repo.commit("main", "config.ts", `// before\nexport const key = "${value}";\n`);
    const a = await attempt(repo, { known: [...known, { name: "CI", value: "true" }] });
    await a.workspace.prepare(signal);
    a.commit("config.ts", `// after\nexport const key = "${value}", on = true;\n`);
    expect((await a.publish()).publication).toBe("updated");
    expect(a.said).toEqual([]);
  });

  test("a person put on their branch before is not the agent's", async () => {
    const repo = repository();
    const theirs = repo.commit(BRANCH, "config.ts", `key = "${value}"\n`);
    const a = await attempt(repo, { known, shared: true, branchSha: theirs });
    await a.workspace.prepare(signal);
    a.commit("config.ts", `// used\nkey = "${value}"\n`);
    expect((await a.publish()).publication).toBe("updated");
  });
});
