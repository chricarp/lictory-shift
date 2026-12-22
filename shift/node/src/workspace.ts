import { join } from "node:path";
import type { Assignment } from "@lictory/shift-contracts/node-protocol";
import { UNCOMMITTED, type GitCredential, type Mirror } from "./git.ts";
import { fetchObjects, LfsHost, NoLfs, objectPath, output, pack, sendObjects } from "./lfs.ts";
import { OBJECTS, type Pointer } from "./pointer.ts";
import type { RunOptions } from "./proc.ts";
import type { Sandbox } from "./sandbox/sandbox.ts";

/** How many paths one change may touch. The hub checks each against the project's protected paths. */
const MAX_FILES = 3000;
const OUT = "refs/shift/out";

/** Runs in the sandbox, as the agent would, so the repository's own configuration can do no more than the agent. */
async function inside(
  sandbox: Sandbox,
  script: string,
  args: string[],
  options: RunOptions = {},
): Promise<string> {
  const result = await sandbox.run(["sh", "-eu", "-c", script, "sh", ...args], {
    timeoutMs: 10 * 60_000,
    ...options,
  });
  if (result.code !== 0)
    throw new Error(
      `Git failed in the sandbox: ${(result.stderr.trim() || result.stdout.trim()).slice(-800)}`,
    );
  return result.stdout.trim();
}

const PREPARE = `
bundle=$1 format=$2 base=$3 branch=$4 ours=$5
git init --quiet --object-format="$format" --initial-branch="$branch" .
git config user.name "Lictory Shift"
git config user.email "shift@users.noreply.invalid"
git fetch --quiet --tags "$bundle" "+$ours/*:refs/shift/in/*"
rm -f "$bundle"
git update-ref "refs/remotes/origin/$base" refs/shift/in/base
`;
/**
 * Git LFS turns pointers into files during the checkout, from what is here already. The address makes
 * every download fail at once, and a pointer without its object stays one.
 */
const LARGE_FILES = `
git lfs install --local --skip-repo >/dev/null
git config lfs.url http://127.0.0.1:9
git config lfs.skipDownloadErrors true
git config lfs.transfer.maxRetries 1
mkdir -p .git/lfs/objects
tar -xf - -C .git/lfs/objects
`;
const CHECKOUT = `
branch=$1 start=$2 earlier=$3 undo=$4
git checkout --quiet -B "$branch" "$start" --
if [ -n "$undo" ]; then git reset --quiet --mixed HEAD~1; fi
if [ -n "$earlier" ]; then git branch --force shift-earlier-work "$earlier"; fi
git for-each-ref --format="delete %(refname)" refs/shift/in | git update-ref --stdin
`;
/** One line for each submodule: its path and address, and `-` when nothing says where it is. */
const SUBMODULES = `
[ -f .gitmodules ] || exit 0
git config --file .gitmodules --name-only --get-regexp '^submodule[.].*[.]path$' | while IFS= read -r key; do
  name=\${key%.path}
  printf '%s\\t%s\\n' "$(git config --file .gitmodules "$key")" "$(git config --file .gitmodules "$name.url" || echo -)"
done
`;
/** As the agent would, over its own way out and without any credential of ours. */
const SUBMODULE = `
export GIT_TERMINAL_PROMPT=0 GIT_ALLOW_PROTOCOL=https:http
git submodule --quiet update --init --recursive --depth 1 -- "$1" || git submodule --quiet update --init --recursive -- "$1"
`;
/** What setup made is not the agent's work: untracked files of it never enter a commit. */
const IGNORE_SETUP = `
exclude=$(git rev-parse --git-path info/exclude)
mkdir -p "$(dirname "$exclude")"
git -c core.quotePath=false ls-files --others --exclude-standard --directory --no-empty-directory |
  sed -e 's/[][*?!#\\\\]/\\\\&/g' -e 's/^/\\//' >> "$exclude"
`;
/** A commit of everything as it is now, beside the agent's own index and branch. */
const SNAPSHOT = `
index=$(git rev-parse --git-path index)
mine=$(mktemp)
trap 'rm -f "$mine"' EXIT
export GIT_INDEX_FILE="$mine"
if [ -z "$(GIT_INDEX_FILE=$index git ls-files --unmerged)" ] && [ -f "$index" ]; then cp "$index" "$mine"; else rm -f "$mine"; git read-tree HEAD; fi
git add --all
tree=$(git write-tree)
out=$(git rev-parse HEAD)
if [ "$tree" != "$(git rev-parse 'HEAD^{tree}')" ]; then
  out=$(printf 'Work in progress\\n\\n%s\\n' "$1" | git -c commit.gpgSign=false commit-tree "$tree" -p HEAD)
fi
git update-ref ${OUT} "$out"
echo "$tree $(git rev-parse HEAD)"
`;
const COMMIT_REST = `
if [ -n "$(git ls-files --unmerged)" ]; then echo unmerged; exit 0; fi
git add --all
if ! git diff --cached --quiet --no-ext-diff; then
  git -c commit.gpgSign=false -c core.hooksPath=/dev/null commit --quiet --no-verify --message "$1"
fi
git update-ref ${OUT} HEAD
echo clean
`;

/** Trying again would end the same way: a person has to change something. */
export class JobError extends Error {}

export type Start = {
  /** Null on the host: the job's branch does not exist yet. */
  branch: string | null;
  base: string;
  start: string;
  /** Work of an earlier attempt that no longer fits on the branch. Kept beside it. */
  earlier: string | null;
  /** The start is a snapshot of uncommitted work, to be uncommitted again. */
  undo: boolean;
};

/** Chooses where an attempt begins, so that neither pushed nor checkpointed work is lost. */
export async function chooseStart(
  mirror: Pick<Mirror, "commit" | "contains">,
  at: { base: string; branch: string | null; resume: string | null },
): Promise<Start> {
  const { base, branch, resume } = at;
  const from = { branch, base };
  if (!resume) return { ...from, start: branch ?? base, earlier: null, undo: false };
  const { parents, uncommitted } = await mirror.commit(resume);
  const undo = uncommitted && parents.length === 1;
  const resumed = { ...from, start: resume, earlier: null, undo };
  if (!branch || (await mirror.contains(resume, branch))) return resumed;
  // The branch has all of it already.
  if (await mirror.contains(branch, resume))
    return { ...from, start: branch, earlier: null, undo: false };
  return { ...from, start: branch, earlier: resume, undo: false };
}

export type Pushed = { branch: string; headSha: string; files: string[] };

/** One attempt's repository: the agent's folder in the sandbox and the supervisor's side of it. */
export class Workspace {
  readonly #mirror: Mirror;
  readonly #sandbox: Sandbox;
  readonly #work: Assignment;
  readonly #credential: (purpose: "read" | "publish") => Promise<GitCredential>;
  readonly #signal: AbortSignal;
  readonly #ours: string;
  #start: Start | null = null;
  readonly #say: (message: string) => void;
  /** Commits whose large files the host has. */
  readonly #sent: string[] = [];
  #checkpoints = 0;
  #last = "";

  constructor(input: {
    mirror: Mirror;
    sandbox: Sandbox;
    assignment: Assignment;
    credential: (purpose: "read" | "publish") => Promise<GitCredential>;
    /** Aborts when the lease is gone. Nothing reaches the host after that. */
    signal: AbortSignal;
    /** Tells people what they should know about this checkout. */
    say?: (message: string) => void;
  }) {
    this.#say = input.say ?? (() => {});
    this.#mirror = input.mirror;
    this.#sandbox = input.sandbox;
    this.#work = input.assignment;
    this.#credential = input.credential;
    this.#signal = input.signal;
    this.#ours = `refs/shift/${input.assignment.attemptId}`;
  }

  async #host(purpose: "read" | "publish") {
    return { url: this.#work.repository.cloneUrl, credential: await this.#credential(purpose) };
  }

  /** Fetches the repository and checks it out for the agent. */
  async prepare(signal: AbortSignal): Promise<Start> {
    const { baseBranch, branch, resumeRef } = this.#work.repository;
    const [base, own] = [`refs/heads/${baseBranch}`, `refs/heads/${branch}`];
    const mirror = this.#mirror;
    const host = await this.#host("read");
    const names = [base, own, ...(resumeRef ? [resumeRef] : [])];
    const { defaultBranch, refs } = await mirror.look(host, names, signal);
    if (!this.#work.job.readOnly && (branch === baseBranch || branch === defaultBranch))
      throw new JobError(
        `${branch} is the ${branch === defaultBranch ? "default" : "base"} branch. Shift only works on a branch of its own.`,
      );
    const sample = refs.get(base);
    if (!sample) throw new JobError(`The repository has no branch ${baseBranch}.`);
    const wanted = [
      { from: base, name: "base" },
      { from: own, name: "branch" },
      ...(resumeRef ? [{ from: resumeRef, name: "resume" }] : []),
    ].filter((r) => refs.has(r.from));
    await mirror.fetch(
      host,
      wanted.map((r) => ({ from: r.from, to: `${this.#ours}/${r.name}` })),
      sample,
      signal,
    );
    const at = async (name: string) =>
      wanted.some((r) => r.name === name) ? mirror.resolve(`${this.#ours}/${name}`) : null;
    const start = await chooseStart(mirror, {
      base: (await at("base"))!,
      branch: await at("branch"),
      resume: await at("resume"),
    });
    this.#start = start;

    const bundle = `${this.#sandbox.paths.tmp}/repository.bundle`;
    const { stream, done } = mirror.bundle(
      wanted.map((r) => `${this.#ours}/${r.name}`),
      signal,
    );
    await inside(this.#sandbox, 'cat > "$1"', [bundle], {
      stdin: stream,
      signal,
      timeoutMs: 30 * 60_000,
    });
    await done;
    await inside(
      this.#sandbox,
      PREPARE,
      [bundle, sample.length === 64 ? "sha256" : "sha1", baseBranch, branch, this.#ours],
      { signal, timeoutMs: 30 * 60_000 },
    );
    this.#sent.push(
      ...[start.base, start.branch, start.start, start.earlier].filter((s) => s !== null),
    );
    await this.#largeFiles(start.start, signal).catch((error: Error) => {
      signal.throwIfAborted();
      this.#say(`Some Git LFS files are only pointers here: ${error.message}`);
    });
    await inside(
      this.#sandbox,
      CHECKOUT,
      [branch, start.start, start.earlier ?? "", start.undo ? "1" : ""],
      { signal, timeoutMs: 30 * 60_000 },
    );
    await this.#submodules(signal);
    return start;
  }

  #lfs(purpose: "read" | "publish"): LfsHost {
    const url = this.#work.repository.cloneUrl;
    if (!/^https?:/.test(url))
      throw new NoLfs("Git LFS needs a repository at an https:// address.");
    return new LfsHost(url, () => this.#credential(purpose), this.#signal);
  }
  async #largeFiles(commit: string, signal: AbortSignal) {
    const wanted = await this.#mirror.pointers(commit);
    if (!wanted.length) return;
    const { code } = await this.#sandbox.run(["git", "lfs", "version"], { timeoutMs: 30_000 });
    if (code !== 0) throw new Error("git-lfs is not installed where jobs run.");
    const folder = join(this.#mirror.dir, OBJECTS);
    let problem: string | null = null;
    let there: Pointer[] = [];
    try {
      ({ there, problem } = await fetchObjects(this.#lfs("read"), wanted, this.#mirror.dir));
    } catch (error) {
      signal.throwIfAborted();
      problem = (error as Error).message;
    }
    // Also without any: what the agent adds has to become a pointer.
    await inside(this.#sandbox, LARGE_FILES, [], {
      stdin: pack(folder, there, signal),
      signal,
      timeoutMs: 60 * 60_000,
    });
    if (problem) throw new Error(problem);
  }
  /** Pushing a pointer whose file the host lacks would leave a repository nobody can check out. */
  async #sendLargeFiles(commit: string) {
    const fresh = await this.#mirror.pointers(commit, this.#sent);
    if (fresh.length) {
      const { paths } = this.#sandbox;
      const open = async ({ oid, size }: Pointer) => {
        const path = `${paths.workspace}/.git/lfs/objects/${objectPath(oid)}`;
        const { code, stdout } = await this.#sandbox.run(["stat", "-c", "%s", path], {
          timeoutMs: 30_000,
        });
        if (code !== 0 || Number(stdout) !== size) return null;
        return output(this.#sandbox.command(["cat", path]), this.#signal);
      };
      try {
        const { missing } = await sendObjects(this.#lfs("publish"), fresh, open);
        if (missing.length)
          this.#say(
            `${missing.length} Git LFS files are missing in the workspace and on the host, such as ${missing[0]!.oid.slice(0, 12)}. Only their pointers are pushed.`,
          );
      } catch (error) {
        if (!(error instanceof NoLfs)) throw error;
        this.#say(`${fresh.length} Git LFS files are pushed as pointers only. ${error.message}`);
      }
    }
    this.#sent.push(commit);
  }

  async #submodules(signal: AbortSignal) {
    const found = await inside(this.#sandbox, SUBMODULES, [], { signal }).catch(() => "");
    for (const line of found.split("\n").filter(Boolean)) {
      const [path = "", url = "-"] = line.split("\t");
      let why = "Its address is not a full https:// one, so Shift cannot tell where it is.";
      if (/^https?:\/\//.test(url)) {
        const { code, stderr } = await this.#sandbox
          .run(["sh", "-eu", "-c", SUBMODULE, "sh", path], { signal, timeoutMs: 10 * 60_000 })
          .catch((error: Error) => {
            signal.throwIfAborted();
            return { code: 1, stderr: error.message };
          });
        if (code === 0) continue;
        why = `Shift fetches public submodules only. ${stderr.trim().split("\n").at(-1)!.slice(0, 300)}`;
      }
      this.#say(`The submodule ${path} is empty here. ${why}`);
    }
  }

  ignoreSetup(): Promise<string> {
    return inside(this.#sandbox, IGNORE_SETUP, [], { signal: this.#signal });
  }

  #take(name: string): Promise<string> {
    const { paths } = this.#sandbox;
    return this.#mirror.take(
      this.#sandbox.command(["git", "upload-pack", "--strict", `${paths.workspace}/.git`]),
      OUT,
      `${this.#ours}/${name}`,
      this.#signal,
    );
  }

  /** Saves the work as it is on the host, or returns null when nothing changed since the last time. */
  async checkpoint(): Promise<{ ref: string; sha: string } | null> {
    if (this.#work.job.readOnly || !this.#start) return null;
    const state = await inside(this.#sandbox, SNAPSHOT, [UNCOMMITTED], { signal: this.#signal });
    if (state === this.#last) return null;
    const sha = await this.#take("checkpoint");
    // Nothing yet that the host does not have.
    if (!this.#last && (sha === this.#start.start || sha === this.#start.base)) {
      this.#last = state;
      return null;
    }
    await this.#sendLargeFiles(sha);
    const ref = `refs/lictory-shift/${this.#work.job.id}/${this.#work.generation}/${this.#checkpoints + 1}`;
    await this.#mirror.push(await this.#host("publish"), sha, ref, null, this.#signal);
    this.#checkpoints++;
    this.#last = state;
    return { ref, sha };
  }

  /** Commits what the agent left uncommitted. False when it stopped in the middle of a merge. */
  async commitRest(message: string): Promise<boolean> {
    return (
      (await inside(this.#sandbox, COMMIT_REST, [message], { signal: this.#signal })) === "clean"
    );
  }

  /** Pushes the job's branch, and only that. Null when the agent changed nothing. */
  async publish(): Promise<Pushed | null> {
    const { branch: name } = this.#work.repository;
    const { base, branch } = this.#start!;
    const head = await this.#take("head");
    if (await this.#mirror.contains(base, head)) return null;
    const fork = await this.#mirror.mergeBase(base, head);
    if (!fork)
      throw new JobError(
        "The agent's branch shares no history with the base branch, so Shift did not push it.",
      );
    const files = await this.#mirror.files(fork, head);
    if (files.length > MAX_FILES)
      throw new JobError(
        `The change touches ${files.length} files; Shift publishes up to ${MAX_FILES}. Split the job.`,
      );
    const long = files.find((f) => f.length > 1000);
    if (long) throw new JobError(`A path is longer than 1000 characters: ${long.slice(0, 120)}…`);
    if (!files.length) return null;
    await this.#sendLargeFiles(head);
    for (const path of await this.#mirror.movedSubmodules(fork, head))
      this.#say(
        `This change moves the submodule ${path} to another commit. Shift does not push submodules: make sure its host has that commit.`,
      );
    // Asking for the credential is also the last look at the lease.
    const host = await this.#host("publish");
    if (head !== branch) {
      const { defaultBranch } = await this.#mirror.look(host, [], this.#signal);
      if (name === defaultBranch)
        throw new JobError(`${name} became the default branch. Choose another branch for the job.`);
      await this.#mirror.push(host, head, `refs/heads/${name}`, branch, this.#signal);
    }
    return { branch: name, headSha: head, files };
  }

  forget(): Promise<void> {
    return this.#mirror.forget(this.#ours);
  }
}
