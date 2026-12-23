import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { MAX_WORK, type Assignment } from "@lictory/shift-contracts/node-protocol";
import type { JobDiff, Publication } from "@lictory/shift-contracts/work";
import { HostError, PART_OF, UNCOMMITTED, type GitCredential, type Mirror } from "./git.ts";
import { isHubError } from "./hub.ts";
import {
  fetchObjects,
  LfsHost,
  NoLfs,
  objectPath,
  output,
  pack,
  sendObjects,
  Verified,
} from "./lfs.ts";
import { Packages } from "./packages.ts";
import { INCOMING, OBJECTS, type Pointer } from "./pointer.ts";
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
/**
 * Shell functions around an index of ours, so the agent's own index and branch stay as they are.
 * `refs/shift/before` and `refs/shift/setup` are the files right before and after the setup command.
 */
const FILES = `
tab=$(printf '\\t')
GIT_INDEX_FILE=$(git rev-parse --git-path index); theirs=$GIT_INDEX_FILE
mine=$(mktemp); notes=$(mktemp)
trap 'rm -f "$mine"* "$notes"' EXIT
export GIT_INDEX_FILE="$mine"

# Adds every file as it is. Git makes a repository inside a folder a link to commits nobody else has,
# so its files go in instead. A worktree of this repository is the agent's own business.
everything() {
  git -c advice.addEmbeddedRepo=false add --all --ignore-errors 2>>"$notes" || :
  { git ls-files --others --exclude-standard | sed -n 's,/$,,p'
    git ls-files --stage | sed -n "s/^160000 [0-9a-f]* 0$tab//p"; } | while IFS= read -r folder; do
    [ -e "$folder/.git" ] || continue
    if [ -f .gitmodules ] && git config --file .gitmodules --get-regexp '[.]path$' | cut -d' ' -f2- | grep -qxF -- "$folder"; then continue; fi
    git rm -r -f --cached --quiet --ignore-unmatch -- ":(literal)$folder"
    [ -d "$folder/.git" ] || continue
    inner=$(export GIT_DIR=$(git rev-parse --absolute-git-dir) GIT_WORK_TREE=. GIT_INDEX_FILE="$GIT_INDEX_FILE.in"
      cd "$folder"; rm -f "$GIT_INDEX_FILE"; everything; git write-tree)
    git read-tree --prefix="$folder/" "$inner"
  done
}
# The tree of all files as they are now.
files_now() {
  if [ -z "$(GIT_INDEX_FILE=$theirs git ls-files --unmerged)" ] && [ -f "$theirs" ]; then cp "$theirs" "$mine"; else rm -f "$mine"; git read-tree HEAD; fi
  everything
  git write-tree
}
# What changed from $1 to $2, on top of $3: file by file, and $2 wins.
apply() {
  rm -f "$mine"
  git read-tree -i -m --aggressive "$1" "$2" "$3"
  left=$(git ls-files --unmerged)
  { printf '%s\\n' "$left" | sed -n "s/^[0-7]* \\([0-9a-f]*\\) [123]$tab/0 \\1$tab/p"
    printf '%s\\n' "$left" | sed -n "s/ 2$tab/ 0$tab/p"; } | git update-index --index-info
  git write-tree
}
`;
const BEFORE_SETUP = `${FILES}
git update-ref --no-deref refs/shift/before "$(files_now)"
`;
const AFTER_SETUP = `${FILES}
git update-ref --no-deref refs/shift/setup "$(files_now)"
`;
/** The first puts all work into git, so that the second can take it away. */
const BASE_FILES = `${FILES}
export GIT_INDEX_FILE="$theirs"
git read-tree --reset -u refs/shift/before
git read-tree --reset -u "$1"
`;
const WORK_ON_TOP = `${FILES}
now=$(files_now)
work=$(apply "$1" refs/shift/before "$now")
export GIT_INDEX_FILE="$theirs"
git read-tree --reset "$now"
git read-tree --reset -u "$work"
git reset --quiet --mixed
git update-ref --no-deref refs/shift/setup "$work"
`;
/**
 * Commits everything that is not a commit yet: with `$2` on the branch, otherwise beside it.
 * Files that are as the setup command left them go back to what they were before it: they are not
 * the agent's, even where it committed them with the rest.
 */
const COMMIT = `${FILES}
if [ -n "$2" ] && [ -n "$(GIT_INDEX_FILE=$theirs git ls-files --unmerged)" ]; then echo unmerged; exit 0; fi
all=$(files_now) tree=$all
if git rev-parse --quiet --verify refs/shift/setup >/dev/null; then tree=$(apply refs/shift/setup "$all" refs/shift/before); fi
out=$(git rev-parse HEAD)
if [ "$tree" != "$(git rev-parse 'HEAD^{tree}')" ]; then
  out=$(printf '%s\\n' "$1" | git -c commit.gpgSign=false commit-tree "$tree" -p HEAD)
fi
git update-ref ${OUT} "$out"
if [ -n "$2" ]; then git -c core.hooksPath=/dev/null update-ref HEAD "$out"; fi
echo "$tree $(git rev-parse HEAD)"
sed -n 's/^error: \\(open\\|unable\\)/\\1/p' "$notes" | sort -u | head -n 5
if [ -n "$2" ]; then git diff --name-only --diff-filter=M "$tree" "$all" | sed 's/^/setup: /' | head -n 20; fi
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
  /** Why the work of an earlier attempt is not here, though there was some. */
  missing: string | null;
};

/** Chooses where an attempt begins, so that neither pushed nor checkpointed work is lost. */
export async function chooseStart(
  mirror: Pick<Mirror, "commit" | "contains">,
  at: { base: string; branch: string | null; resume: string | null },
): Promise<Omit<Start, "missing">> {
  const { base, branch, resume } = at;
  const from = { branch, base };
  if (!resume) return { ...from, start: branch ?? base, earlier: null, undo: false };
  const { parents, uncommitted } = await mirror.commit(resume);
  const undo = uncommitted && parents.length === 1;
  const resumed = { ...from, start: resume, earlier: null, undo };
  if (!branch || (await mirror.contains(resume, branch))) return resumed;
  const whole = (await mirror.commit(branch)).partOf;
  if (whole && (await mirror.contains(resume, whole).catch(() => false))) return resumed;
  // The branch has all of it already.
  if (await mirror.contains(branch, resume))
    return { ...from, start: branch, earlier: null, undo: false };
  return { ...from, start: branch, earlier: resume, undo: false };
}

export type Pushed = { branch: string; headSha: string; files: string[] };
export type Outcome = {
  publication: Publication;
  pushed: Pushed | null;
  /** The whole work, also where the host took only a part of it. */
  headSha: string;
  /** What the host does not have of it, and why. */
  held: { files: string[]; why: string } | null;
};
/** Where work goes that the code host does not take. */
export type Keeper = {
  put(at: { base: string; head: string }, file: string): Promise<unknown>;
  get(file: string): Promise<unknown>;
};

/** Files the host named, or meant, when it refused a push. The rest it would take. */
function refused(said: string, files: string[]): string[] {
  const workflows = /update workflow/i.test(said);
  const named = new Set(
    [
      ...said.matchAll(/\bFile (.+?) is [\d.]+ [KMG]B; this exceeds|^\W*path: (.+?)(?::\d+)?$/gm),
    ].map((m) => m[1] ?? m[2]),
  );
  return files.filter((f) => named.has(f) || (workflows && f.startsWith(".github/workflows/")));
}
export const few = (files: string[]) =>
  files.slice(0, 5).join(", ") + (files.length > 5 ? ` and ${files.length - 5} more` : "");

/** One attempt's repository: the agent's folder in the sandbox and the supervisor's side of it. */
export class Workspace {
  readonly #mirror: Mirror;
  /** Null: the agent was done before, and only its work is left. */
  readonly #sandbox: Sandbox | null;
  readonly #work: Assignment;
  readonly #credential: (purpose: "read" | "publish") => Promise<GitCredential>;
  readonly #keeper: Keeper;
  readonly #dir: string;
  /** Asked each time: the hub may be away for a while and come back. */
  readonly #lease: { readonly signal: AbortSignal };
  get #signal(): AbortSignal {
    return this.#lease.signal;
  }
  readonly #ours: string;
  #start: Start | null = null;
  readonly #say: (message: string) => void;
  /** Commits whose large files the host has. */
  readonly #sent: string[] = [];
  readonly #stamped = new Map<string, string>();
  /** Commits without what the host refused, by the whole one. */
  readonly #parts = new Map<string, string>();
  #checkpoints = 0;
  /** The host said no to a checkpoint. It is not asked again about every one. */
  #declined = false;
  #last = "";
  #saved: string | null = null;

  constructor(input: {
    mirror: Mirror;
    sandbox: Sandbox | null;
    assignment: Assignment;
    credential: (purpose: "read" | "publish") => Promise<GitCredential>;
    keeper: Keeper;
    /** The node's folder for work nobody else has. */
    dir: string;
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
    this.#keeper = input.keeper;
    this.#dir = input.dir;
    this.#lease = input;
    this.#ours = `refs/shift/${input.assignment.attemptId}`;
  }

  async #host(purpose: "read" | "publish") {
    return { url: this.#work.repository.cloneUrl, credential: await this.#credential(purpose) };
  }
  #inside(script: string, args: string[], options: RunOptions = {}): Promise<string> {
    return inside(this.#sandbox!, script, args, { signal: this.#signal, ...options });
  }

  /** The first of these files that the base branch has. No sandbox is needed, and no agent wrote it. */
  async baseFile(paths: string[], signal: AbortSignal): Promise<string | null> {
    const from = `refs/heads/${this.#work.repository.baseBranch}`;
    const host = await this.#host("read");
    const { refs } = await this.#mirror.look(host, [from], signal);
    const sample = refs.get(from);
    if (!sample) return null;
    const to = `${this.#ours}/base`;
    await this.#mirror.fetch(host, [{ from, to }], sample, signal);
    for (const path of paths) {
      const text = await this.#mirror.file(to, path);
      if (text !== null) return text;
    }
    return null;
  }

  /** Fetches the repository and what an earlier attempt left, and checks it out for the agent. */
  async prepare(signal: AbortSignal): Promise<Start> {
    const { baseBranch, branch, resumeRef, resumeSha } = this.#work.repository;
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
    // Someone else may have moved it. What the hub noted is what the agent left.
    const intact = resumeRef && (!resumeSha || refs.get(resumeRef) === resumeSha);
    const wanted = [
      { from: base, name: "base" },
      { from: own, name: "branch" },
      ...(intact ? [{ from: resumeRef, name: "resume" }] : []),
    ].filter((r) => refs.has(r.from));
    await mirror.fetch(
      host,
      wanted.map((r) => ({ from: r.from, to: `${this.#ours}/${r.name}` })),
      sample,
      signal,
    );
    const found = wanted.map((r) => r.name);
    const at = async (name: string) =>
      found.includes(name) ? mirror.resolve(`${this.#ours}/${name}`) : null;
    await mirror.keep(baseBranch, (await at("base"))!);
    let missing: string | null = null;
    if (resumeSha && !resumeRef) missing = await this.#fromHub(resumeSha, signal);
    else if (resumeRef && !found.includes("resume"))
      missing = refs.has(resumeRef)
        ? "Someone changed it on the code host."
        : "The code host no longer has it.";
    if (!resumeRef && !missing && resumeSha) found.push("resume");
    const start = {
      ...(await chooseStart(mirror, {
        base: (await at("base"))!,
        branch: await at("branch"),
        resume: await at("resume"),
      })),
      missing,
    };
    if (this.#work.job.reviewHeadSha && start.start !== this.#work.job.reviewHeadSha)
      throw new JobError(
        "The review commit is no longer on the branch. Refresh the change and run a new review.",
      );
    this.#start = start;
    if (missing)
      this.#say(
        `The saved work of the earlier attempt${resumeSha ? ` (${resumeSha.slice(0, 7)})` : ""} is missing. ${missing} This attempt starts from ${start.branch ? "what is on its branch" : baseBranch}.`,
      );
    this.#sent.push(
      ...[start.base, start.branch, start.start, start.earlier].filter((s) => s !== null),
    );
    if (!this.#sandbox) {
      if (missing || start.earlier)
        throw new JobError(
          missing
            ? "There is nothing left to publish. Run the job again."
            : `${branch} moved on the code host. Send the job back, so the agent brings both together.`,
        );
      return start;
    }

    const bundle = `${this.#sandbox.paths.tmp}/repository.bundle`;
    const { stream, done } = mirror.bundle(
      found.map((name) => `${this.#ours}/${name}`),
      signal,
    );
    const long = { signal, timeoutMs: 30 * 60_000 };
    await this.#inside('cat > "$1"', [bundle], { stdin: stream, ...long });
    await done;
    await this.#inside(
      PREPARE,
      [bundle, sample.length === 64 ? "sha256" : "sha1", baseBranch, branch, this.#ours],
      long,
    );
    await this.#largeFiles(start.start, signal).catch((error: Error) => {
      signal.throwIfAborted();
      this.#say(`Some Git LFS files are only pointers here: ${error.message}`);
    });
    await this.#inside(
      CHECKOUT,
      [branch, start.start, start.earlier ?? "", start.undo ? "1" : ""],
      long,
    );
    await this.#submodules(signal);
    return start;
  }
  /** Null when it is here now, else why not. */
  async #fromHub(sha: string, signal: AbortSignal): Promise<string | null> {
    const file = join(this.#mirror.dir, `kept.${randomUUID()}`);
    try {
      await this.#keeper.get(file);
      await this.#mirror.receive(file, sha, `${this.#ours}/resume`, signal);
      return null;
    } catch (error) {
      signal.throwIfAborted();
      if (isHubError(error, "lease_lost")) throw error;
      return (error as Error).message;
    } finally {
      await rm(file, { force: true });
    }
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
    const { code } = await this.#sandbox!.run(["git", "lfs", "version"], { timeoutMs: 30_000 });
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
    await this.#inside(LARGE_FILES, [], {
      stdin: pack(folder, there, signal),
      signal,
      timeoutMs: 60 * 60_000,
    });
    if (problem) throw new Error(problem);
  }
  /** A large file the agent made, or one that is still on this node. */
  async #largeFile({ oid, size }: Pointer) {
    const kept = join(this.#mirror.dir, OBJECTS, objectPath(oid));
    if ((await stat(kept).catch(() => null))?.size === size)
      return output(["cat", kept], this.#signal, { PATH: process.env.PATH! });
    if (!this.#sandbox) return null;
    const path = `${this.#sandbox.paths.workspace}/.git/lfs/objects/${objectPath(oid)}`;
    const { code, stdout } = await this.#sandbox.run(["stat", "-c", "%s", path], {
      timeoutMs: 30_000,
    });
    if (code !== 0 || Number(stdout) !== size) return null;
    return output(this.#sandbox.command(["cat", path]), this.#signal);
  }
  /** A pointer whose file the host lacks would leave a repository nobody can check out. */
  async #sendLargeFiles(commit: string, final: boolean) {
    const fresh = await this.#mirror.pointers(commit, this.#sent);
    if (fresh.length) {
      try {
        const { missing } = await sendObjects(this.#lfs("publish"), fresh, (o) =>
          this.#largeFile(o),
        );
        if (missing.length) {
          const why = `${missing.length} Git LFS files are missing in the workspace and on the host, such as ${missing[0]!.oid.slice(0, 12)}.`;
          if (final) throw new JobError(`${why} Send the job back to add or remove them.`);
          this.#say(why);
        }
      } catch (error) {
        if (!(error instanceof NoLfs)) throw error;
        this.#say(`${fresh.length} Git LFS files are pushed as pointers only. ${error.message}`);
      }
    }
    this.#sent.push(commit);
  }
  /** The sandbox goes. What of it is in no commit stays on this node. */
  async #holdLargeFiles(commit: string) {
    for (const object of await this.#mirror.pointers(commit, this.#sent)) {
      const to = join(this.#mirror.dir, OBJECTS, objectPath(object.oid));
      const part = join(this.#mirror.dir, INCOMING, randomUUID());
      const content = (await stat(to).catch(() => null)) ? null : await this.#largeFile(object);
      if (!content) continue;
      for (const path of [to, part]) await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await pipeline(content, new Verified(object), createWriteStream(part, { mode: 0o600 }));
      await rename(part, to);
    }
  }

  async #submodules(signal: AbortSignal) {
    const found = await this.#inside(SUBMODULES, [], { signal }).catch(() => "");
    for (const line of found.split("\n").filter(Boolean)) {
      const [path = "", url = "-"] = line.split("\t");
      let why = "Its address is not a full https:// one, so Shift cannot tell where it is.";
      if (/^https?:\/\//.test(url)) {
        const { code, stderr } = await this.#sandbox!.run(
          ["sh", "-eu", "-c", SUBMODULE, "sh", path],
          { signal, timeoutMs: 10 * 60_000 },
        ).catch((error: Error) => {
          signal.throwIfAborted();
          return { code: 1, stderr: error.message };
        });
        if (code === 0) continue;
        why = `Shift fetches public submodules only. ${stderr.trim().split("\n").at(-1)!.slice(0, 300)}`;
      }
      this.#say(`The submodule ${path} is empty here. ${why}`);
    }
  }

  /**
   * Runs the setup command on the work as it is, because that says what it needs. Work that was cut
   * off in the middle can break it, so then it runs on the base branch and the work goes back on top.
   */
  async setup(run: () => Promise<void>): Promise<void> {
    const { base, start } = this.#start!;
    const packages = new Packages(this.#sandbox!, this.#mirror.dir, this.#signal);
    await packages.unpack();
    await this.#inside(BEFORE_SETUP, []);
    try {
      await run();
      if (start === base) await packages.keep();
      await this.#inside(AFTER_SETUP, []);
    } catch (error) {
      if (!(error instanceof JobError) || start === base) throw error;
      this.#say(
        "The setup command failed on the work so far, so it runs on the base branch. What the work adds to its dependencies may be missing.",
      );
      await this.#inside(BASE_FILES, [base]);
      await run();
      await this.#inside(WORK_ON_TOP, [base]);
    }
  }

  async #take(name: string): Promise<string> {
    const { base, branch, start, earlier } = this.#start!;
    const ref = `${this.#ours}/${name}`;
    const taken = await this.#mirror.take(
      this.#sandbox!.command([
        "git",
        "upload-pack",
        "--strict",
        `${this.#sandbox!.paths.workspace}/.git`,
      ]),
      OUT,
      ref,
      this.#signal,
    );
    const known = [base, branch, start, earlier].filter((s) => s !== null);
    const trailers = this.#work.job.trailers ?? [];
    const sha = await this.#mirror.stamp(taken, known, trailers, this.#stamped);
    if (sha !== taken) await this.#mirror.point(ref, sha);
    return sha;
  }

  /** Saves the work as it is, or returns null when nothing changed since the last time. */
  async checkpoint(): Promise<{ ref: string; sha: string } | null> {
    if (this.#work.job.reviewHeadSha || !this.#start || !this.#sandbox) return null;
    const [state = "", ...unread] = (
      await this.#inside(COMMIT, [`Work in progress\n\n${UNCOMMITTED}`, ""])
    ).split("\n");
    if (state === this.#last) return null;
    if (unread.length) this.#say(`Some files cannot be saved: ${unread.join(". ")}`);
    const sha = await this.#take("checkpoint");
    // Nothing yet that the host does not have.
    if (!this.#last && (sha === this.#start.start || sha === this.#start.base)) {
      this.#last = state;
      return null;
    }
    const ref = await this.#save(sha);
    this.#last = state;
    return { ref, sha };
  }
  /** On the code host, or with the hub while the host does not take it, or never may. */
  async #save(sha: string): Promise<string> {
    if (!this.#declined && !this.#work.job.readOnly)
      try {
        await this.#sendLargeFiles(sha, false);
        // A number is never used twice: the push before may have arrived without us knowing.
        const ref = `refs/lictory-shift/${this.#work.job.id}/${this.#work.generation}/${++this.#checkpoints}`;
        await this.#mirror.push(await this.#host("publish"), sha, ref, null, this.#signal);
        return ref;
      } catch (error) {
        this.#signal.throwIfAborted();
        if (isHubError(error)) throw error;
        this.#declined = error instanceof HostError && error.refused;
      }
    await this.#keep(sha, "checkpoint");
    return "hub";
  }
  async #keep(sha: string, name: string) {
    const { base } = this.#start!;
    if (await this.#mirror.contains(base, sha)) return;
    await this.#holdLargeFiles(sha);
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    const file = join(this.#dir, `${this.#work.job.id}.bundle`);
    await this.#mirror.save(`${this.#ours}/${name}`, base, file);
    const { size } = await stat(file);
    if (size > MAX_WORK)
      throw new Error(
        `The code host does not take this work and its ${Math.ceil(size / 2 ** 20)} MB are too much for the hub. It is on this node in ${file}.`,
      );
    await this.#keeper.put({ base, head: sha }, file);
    await rm(file, { force: true });
  }

  /** Commits what the agent left uncommitted. False when it stopped in the middle of a merge. */
  async commitRest(message: string): Promise<boolean> {
    if (!this.#sandbox) return true;
    const said = (await this.#inside(COMMIT, [message, "1"])).split("\n");
    if (said[0] === "unmerged") return false;
    const setup = said.flatMap((line) => (line.startsWith("setup: ") ? [line.slice(7)] : []));
    if (setup.length)
      this.#say(`Left out, because only the setup command changed it: ${few(setup)}.`);
    return true;
  }

  /** Brings the work to the job's branch, and only there. */
  async publish(): Promise<Outcome> {
    const { base, branch } = this.#start!;
    const mirror = this.#mirror;
    const headSha = this.#sandbox
      ? await this.#take("head")
      : (this.#saved ??= await this.#whole());
    const fork = await mirror.mergeBase(base, headSha);
    if (!fork)
      throw new JobError(
        "The agent's branch shares no history with the base branch, so Shift did not push it.",
      );
    const files = await mirror.files(fork, headSha);
    const long = files.find((f) => f.length > 1000);
    if (long) throw new JobError(`A path is longer than 1000 characters: ${long.slice(0, 120)}…`);
    if (files.length > MAX_FILES)
      throw new JobError(
        `The change touches ${files.length} files; Shift publishes up to ${MAX_FILES}. Split the job.`,
      );
    const none = { pushed: null, headSha, held: null };
    if (!files.length) {
      const before = branch && (await mirror.mergeBase(base, branch));
      if (!before || !(await mirror.files(before, branch)).length)
        return { publication: "none", ...none };
      // The host has to show that nothing is left, or the old change could still be merged there.
      await this.#push(headSha);
      return {
        ...none,
        publication: "emptied",
        pushed: { branch: this.#work.repository.branch, headSha, files },
      };
    }
    await this.#sendLargeFiles(headSha, true);
    for (const path of await mirror.movedSubmodules(fork, headSha))
      this.#say(
        `This change moves the submodule ${path} to another commit. Shift does not push submodules: make sure its host has that commit.`,
      );
    let pushed = headSha;
    let held: Outcome["held"] = null;
    try {
      await this.#push(headSha);
    } catch (error) {
      if (!(error instanceof HostError) || !error.refused) throw error;
      const paths = refused(error.message, files);
      if (!paths.length || paths.length === files.length) throw error;
      pushed = await this.#part(headSha, fork, paths);
      await this.#push(pushed);
      held = { files: paths, why: error.message };
    }
    return {
      publication: pushed === branch ? "unchanged" : "updated",
      headSha,
      pushed: {
        branch: this.#work.repository.branch,
        headSha: pushed,
        files: held ? files.filter((f) => !held.files.includes(f)) : files,
      },
      held,
    };
  }
  /** Saved work, with a commit of its own for what the agent had not committed. */
  async #whole(): Promise<string> {
    const { start, undo } = this.#start!;
    if (!undo) return start;
    const { tree, parents } = await this.#mirror.commit(start);
    const { title, trailers = [] } = this.#work.job;
    return this.#mirror.commitTree(tree, parents, [title, trailers.join("\n")].join("\n\n").trim());
  }
  async #push(sha: string) {
    const { branch } = this.#start!;
    const name = this.#work.repository.branch;
    // Asking for the credential is also the last look at the lease.
    const host = await this.#host("publish");
    if (sha === branch) return;
    const { defaultBranch } = await this.#mirror.look(host, [], this.#signal);
    if (name === defaultBranch)
      throw new JobError(`${name} became the default branch. Choose another branch for the job.`);
    await this.#mirror.push(host, sha, `refs/heads/${name}`, branch, this.#signal);
  }
  /** One commit with everything but `paths`: the ones the agent made have them in their history. */
  async #part(head: string, fork: string, paths: string[]): Promise<string> {
    const known = this.#parts.get(head);
    if (known) return known;
    const { branch } = this.#start!;
    const mirror = this.#mirror;
    const tree = await mirror.without(head, fork, paths);
    const parents = !branch
      ? [fork]
      : (await mirror.contains(branch, fork))
        ? [branch]
        : [branch, fork];
    if (branch && (await mirror.commit(branch)).tree === tree) return branch;
    const { title, trailers = [] } = this.#work.job;
    const sha = await mirror.commitTree(
      tree,
      parents,
      `${title}\n\n${[...trailers, PART_OF + head].join("\n")}`,
    );
    this.#parts.set(head, sha);
    return sha;
  }

  /** Has the hub keep the finished work, for a person or a later attempt to publish. */
  async keep(): Promise<void> {
    if (!this.#sandbox) return;
    await this.#keep(await this.#take("head"), "head");
  }

  /** The whole change up to `head`, for people to read. */
  async change(
    head: string,
    held: Outcome["held"] = null,
  ): Promise<
    Pick<JobDiff, "files" | "truncated"> & { base: string; head: string; patch: string | null }
  > {
    const { base } = this.#start!;
    const fork = (await this.#mirror.mergeBase(base, head)) ?? base;
    const { files, truncated } = await this.#mirror.diff(fork, head);
    for (const file of files)
      if (held?.files.includes(file.path)) file.held = held.why.slice(0, 1000);
    const patch = files.length ? await this.#mirror.patch(fork, head, this.#work.job.title) : null;
    return { base: fork, head, files, truncated, patch };
  }

  async forget(): Promise<void> {
    await this.#mirror.forget(this.#ours);
  }
}
