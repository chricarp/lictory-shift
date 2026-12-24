import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { MAX_WORK, type Assignment } from "@lictory/shift-contracts/node-protocol";
import type { JobDiff, Publication } from "@lictory/shift-contracts/work";
import {
  diskFailed,
  HostError,
  MirrorError,
  REPLACED,
  UNCOMMITTED,
  type GitCredential,
  type Host,
  type Mirror,
} from "./git.ts";
import { isHubError } from "./hub.ts";
import {
  describe,
  LEFT,
  marksOf,
  search,
  without,
  type Leak,
  type Mark,
  type Secret,
} from "./leaks.ts";
import { fetchObjects, LfsHost, NoLfs, objectPath, pack, sendObjects, Verified } from "./lfs.ts";
import { Packages } from "./packages.ts";
import { OBJECTS, type Pointer } from "./pointer.ts";
import { output, type RunOptions } from "./proc.ts";
import type { Sandbox } from "./sandbox/sandbox.ts";
import { expire, KEPT_DAYS } from "./state.ts";

/** How many paths one change may touch. The hub checks each against the project's protected paths. */
const MAX_FILES = 3000;
const OUT = "refs/shift/out";
const DRAFT = `Work in progress\n\n${UNCOMMITTED}`;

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

/**
 * The address makes every download of Git LFS fail at once, and a pointer without its object stays one.
 * An image may have Git LFS on for everything, so this holds before anything is checked out.
 */
const PREPARE = `
bundle=$1 format=$2 base=$3 branch=$4 ours=$5
git init --quiet --object-format="$format" --initial-branch="$branch" .
git config user.name "Lictory Shift"
git config user.email "shift@users.noreply.invalid"
git config lfs.url http://127.0.0.1:9
git config lfs.skipDownloadErrors true
git config lfs.transfer.maxRetries 1
git fetch --quiet --no-tags "$bundle" "+$ours/*:refs/shift/in/*" "+$ours/tags/*:refs/tags/*"
rm -f "$bundle"
git update-ref "refs/remotes/origin/$base" refs/shift/in/base
`;
/** Git LFS turns pointers into files during the checkout, from what is here already. */
const LARGE_FILES = `
git lfs install --local --skip-repo >/dev/null
mkdir -p .git/lfs/objects
tar -xf - -C .git/lfs/objects
`;
const REST = `
if [ -n "$undo" ]; then git reset --quiet --mixed HEAD~1; fi
if [ -n "$earlier" ]; then git branch --force shift-earlier-work "$earlier"; fi
git for-each-ref --format="delete %(refname)" refs/shift/in | git update-ref --stdin
`;
const CHECKOUT = `
branch=$1 start=$2 earlier=$3 undo=$4
git checkout --quiet -B "$branch" "$start" --
${REST}`;
/** For setup alone: nothing of the work is in the folder yet. */
const CHECKOUT_BASE = `git checkout --quiet -B "$1" "$2" --`;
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
git -C "$1" update-ref "refs/shift/seen/$(git -C "$1" rev-parse HEAD)" HEAD
`;
/**
 * Shell functions around an index of ours, so the agent's own index and branch stay as they are.
 * `refs/shift/before` and `refs/shift/setup` are the files right before and after the setup command.
 */
const FILES = `
tab=$(printf '\\t')
GIT_INDEX_FILE=$(git rev-parse --git-path index); theirs=$GIT_INDEX_FILE
mine=$(mktemp); notes=$(mktemp)
trap 'rm -rf "$mine"* "$notes"' EXIT
# Git's words are read below.
export GIT_INDEX_FILE="$mine" LANGUAGE=C; : > "$mine.left"; at=

# What of a submodule its own host does not have: edits to its files and the commit it is at, as one
# hash, then the names of new files, which may also be what builds and tests leave.
edits() {
  (unset GIT_INDEX_FILE GIT_DIR GIT_WORK_TREE; cd "$1"; at=$2
    git diff --binary --submodule=diff --ignore-submodules=untracked HEAD > "$mine.edits" || exit 1
    head=$(git rev-parse HEAD)
    if [ -z "$(git for-each-ref --count=1 --contains "$head" refs/remotes refs/shift/seen)" ]; then
      # In an empty repository, or git would find it here and not ask.
      rm -rf "$mine.ask"; git init --quiet --bare "$mine.ask"
      if url=$(git remote get-url origin 2>/dev/null) && GIT_TERMINAL_PROMPT=0 GIT_ALLOW_PROTOCOL=https:http:file \
        timeout 60 git -C "$mine.ask" fetch --quiet --depth 1 -- "$url" "$head" 2>/dev/null
      then git update-ref "refs/shift/seen/$head" "$head"; else echo "$head" >> "$mine.edits"; fi
    fi
    [ ! -s "$mine.edits" ] || echo "submodule: $(git hash-object --stdin < "$mine.edits") $at"
    git ls-files --others --exclude-standard |
      while IFS= read -r file; do printf 'added: - %s/%s\\n' "$at" "$file"; done)
}
# Adds every file as it is. Git makes a repository inside a folder a link to commits nobody else has,
# so its files go in instead. A worktree of this repository is the agent's own business.
everything() {
  if ! git -c advice.addEmbeddedRepo=false add --all --ignore-errors 2>"$notes"; then
    # Some files stopped it, and may have kept the rest out: in parts, then one by one. What is still
    # left is named. A folder here is a repository without a commit, whose files go in below.
    git ls-files -z --modified --others --exclude-standard 2>/dev/null |
      xargs -0 -n 100 git --literal-pathspecs add --all --ignore-errors -- 2>/dev/null || true
    git ls-files -z --modified --others --exclude-standard 2>/dev/null | xargs -0 -n 1 sh -c '
      case $2 in ""|*/) exit 0; esac; if [ -e "$2/.git" ]; then exit 0; fi
      if git --literal-pathspecs add --all -- "$2" 2>/dev/null; then exit 0; fi
      if [ ! -e "$2" ] && [ ! -L "$2" ] && [ -x "$(dirname -- "$2")" ]; then exit 0; fi
      printf "unread: %s %s\\n" "$(cksum < "$2" 2>/dev/null | tr " " -)" "$1$(printf %s "$2" | tr "\\n" "?")"
    ' sh "$at" >> "$mine.left"
  fi
  sed -n "s,^warning: could not open directory '\\(.*/\\)': .*,\\1,p" "$notes" | sort -u |
    while IFS= read -r folder; do echo "unread: - $at$folder" >> "$mine.left"; done
  { git ls-files --others --exclude-standard 2>/dev/null | sed -n 's,/$,,p'
    git ls-files --stage | sed -n "s/^160000 [0-9a-f]* 0$tab//p"; } | while IFS= read -r folder; do
    [ -e "$folder/.git" ] || continue
    if [ -f .gitmodules ] && git config --file .gitmodules --get-regexp '[.]path$' | cut -d' ' -f2- | grep -qxF -- "$folder"; then
      edits "$folder" "$at$folder" >> "$mine.left" || echo "submodule: unreadable $at$folder" >> "$mine.left"
      continue
    fi
    git rm -r -f --cached --quiet --ignore-unmatch -- ":(literal)$folder"
    [ -d "$folder/.git" ] || continue
    inner=$(export GIT_DIR=$(git rev-parse --absolute-git-dir) GIT_WORK_TREE=. GIT_INDEX_FILE="$GIT_INDEX_FILE.in"
      cd "$folder"; rm -f "$GIT_INDEX_FILE"; at="$at$folder/"; everything; git write-tree)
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
git update-ref --no-deref refs/shift/parent HEAD
git update-ref --no-deref refs/shift/before "$(files_now)"
`;
const AFTER_SETUP = `${FILES}
git update-ref --no-deref refs/shift/setup "$(files_now)"
cp "$mine.left" "$(git rev-parse --git-path shift-left)"
`;
/** After setup ran on `$5`: the work comes as if it had been there before, and what setup made stays around it. */
const WORK_ON_TOP = `${FILES}
branch=$1 start=$2 earlier=$3 undo=$4 base=$5
now=$(files_now)
files=$(git rev-parse "$start^{tree}")
work=$(apply "$base" "$files" "$now")
export GIT_INDEX_FILE="$theirs"
git read-tree --reset "$now"
git read-tree --reset -u "$work"
git symbolic-ref HEAD "refs/heads/$branch"
git update-ref "refs/heads/$branch" "$start"
git reset --quiet --mixed
${REST}
git update-ref --no-deref refs/shift/parent HEAD
git update-ref --no-deref refs/shift/before "$files"
`;
/**
 * Commits everything that is not a commit yet: with `$2` on the branch, otherwise beside it.
 * Files that are as the setup command left them go back to what they were before it: they are not
 * the agent's, even where it committed them with the rest. `$3` is the base branch.
 */
const COMMIT = `${FILES}
if [ -n "$2" ] && [ -n "$(GIT_INDEX_FILE=$theirs git ls-files --unmerged)" ]; then echo unmerged; exit 0; fi
all=$(files_now) tree=$all
out=$(git rev-parse HEAD)
if setup=$(git rev-parse --quiet --verify refs/shift/setup) && [ "$setup" != "$(git rev-parse refs/shift/before)" ]; then
  parent=$(git rev-parse refs/shift/parent) before=$(git rev-parse refs/shift/before)
  base=$(git rev-parse --quiet --verify "refs/remotes/origin/$3") || base=$parent
  # A newer base the agent brought in stays in history, or the host would go on seeing the conflict.
  fork=$(git merge-base HEAD "$base") || fork=$parent
  heads="$parent $fork"
  if git merge-base --is-ancestor "$fork" "$parent"; then heads=$parent
  elif git merge-base --is-ancestor "$parent" "$fork"; then heads=$fork; fi
  # What setup changed goes back to the newer base where that changed it too.
  if [ "$heads" != "$parent" ] && old=$(git merge-base "$parent" "$fork"); then
    rm -f "$mine"; git read-tree "$before"
    git diff --name-only --no-renames -z "$before" refs/shift/setup |
      xargs -0 git --literal-pathspecs diff-tree -r --no-renames "$old" "$fork" -- |
      sed -n "s/^:[0-7]* \\([0-7]*\\) [0-9a-f]* \\([0-9a-f]*\\) [A-Z]$tab/\\1 \\2$tab/p" | git update-index --index-info
    before=$(git write-tree)
  fi
  tree=$(apply refs/shift/setup "$all" "$before")
  # A later deletion cannot remove setup output from an earlier commit or its mail patch.
  if [ "$out" != "$parent" ]; then
    git diff --name-only --no-renames refs/shift/before refs/shift/setup > "$mine.setup"
    git log --format= -c --name-only --no-renames "$parent..HEAD" --not "$base" > "$mine.history"
    if grep -Fxf "$mine.setup" "$mine.history" >/dev/null; then
      # Filtering setup output must not turn a rewrite into a fast-forward.
      if [ -n "$4" ] && ! git merge-base --is-ancestor "$4" HEAD; then heads=$fork; fi
      committed=$(apply refs/shift/setup HEAD "$before")
      out=$heads
      if [ "$heads" = "$parent $fork" ] || [ "$committed" != "$(git rev-parse "$out^{tree}")" ]; then
        message=$(git log --reverse --no-merges --format=%B "$parent..HEAD" --not "$base")
        out=$(printf '%s\\n' "\${message:-$(git log -1 --format=%B HEAD)}" |
          git -c commit.gpgSign=false commit-tree "$committed" $(printf ' -p %s' $heads))
      fi
    fi
  fi
  if [ -n "$2" ]; then git update-ref --no-deref refs/shift/before "$before"; fi
fi
if [ "$tree" != "$(git rev-parse "$out^{tree}")" ]; then
  out=$(printf '%s\\n' "$1" | git -c commit.gpgSign=false commit-tree "$tree" -p "$out")
fi
git update-ref ${OUT} "$out"
if [ -n "$2" ]; then
  git -c core.hooksPath=/dev/null update-ref HEAD "$out"
  git update-ref --no-deref refs/shift/parent "$out"
fi
echo "$tree $(git rev-parse HEAD)"
known=$(git rev-parse --git-path shift-left); [ -f "$known" ] || known=/dev/null
grep -vxFf "$known" "$mine.left" || true
if [ -n "$2" ]; then git diff --name-only --diff-filter=M "$tree" "$all" | sed 's/^/setup: /' | head -n 20; fi
`;

const TREE = `${FILES}
files_now
`;

/** Trying again would end the same way: a person has to change something. */
export class JobError extends Error {}
/** The work holds a secret. Only the agent can take it out. */
export class LeakError extends JobError {}
/** Others pushed to the branch while the agent worked. */
export class MovedError extends JobError {
  constructor(branch: string) {
    super(
      `${branch} moved on the code host, so Shift did not overwrite it. Retry, and the agent brings both together.`,
    );
  }
}

export type Start = {
  /** Null on the host: the job's branch does not exist yet. */
  branch: string | null;
  base: string;
  start: string;
  /** Work of an earlier attempt that no longer fits on the branch. Kept beside it. */
  earlier: string | null;
  /** The start is a snapshot of uncommitted work, to be uncommitted again. */
  undo: boolean;
  /** Secrets whose values Shift took out of the saved work, and where. */
  replaced?: string | null;
};

/** Chooses where an attempt begins, so that neither pushed nor checkpointed work is lost. */
export async function chooseStart(
  mirror: Pick<Mirror, "commit" | "contains">,
  at: { base: string; branch: string | null; resume: string | null; rewound?: boolean },
): Promise<Start> {
  const { base, branch, resume, rewound } = at;
  const from = { branch, base };
  if (!resume) return { ...from, start: branch ?? base, earlier: null, undo: false };
  const { parents, uncommitted, replaced } = await mirror.commit(resume);
  const undo = uncommitted && parents.length === 1;
  const resumed = { ...from, start: resume, earlier: null, undo, replaced };
  // What a person took off the branch does not return with the work that was built on it.
  if (!branch || (!rewound && (await mirror.contains(resume, branch)))) return resumed;
  // The branch has all of it already.
  if (await mirror.contains(branch, resume))
    return { ...from, start: branch, earlier: null, undo: false };
  return { ...from, start: branch, earlier: resume, undo: false, replaced };
}

export type Pushed = { branch: string; headSha: string; files: string[] };
export type Outcome = {
  publication: Publication;
  pushed: Pushed | null;
  headSha: string;
};
/** Where work goes that the code host does not take. */
export type Keeper = {
  put(at: { base: string; head: string }, file: string): Promise<unknown>;
  get(file: string): Promise<unknown>;
  /** Which of these jobs are over. */
  ended(jobs: string[]): Promise<string[]>;
};

// Only a person's retry goes on from what a person did to the branch.
const deleted = ({ branch, shared }: Assignment["repository"]) =>
  `${branch} was deleted on the code host, so Shift did not push to it. ${shared ? "Restore it there and retry." : "Retry to create it again with this work."}`;

const few = (files: string[]) =>
  files.slice(0, 5).join(", ") + (files.length > 5 ? ` and ${files.length - 5} more` : "");

/** Beyond this the oldest of ended jobs go earlier. */
const KEPT_BYTES = 2 * 2 ** 30;

/** Puts the readable files of a sandbox into one file of `dir`. Nothing here ever unpacks it. */
export async function archive(
  sandbox: Sandbox,
  dir: string,
  { job, attemptId }: Pick<Assignment, "job" | "attemptId">,
  signal: AbortSignal,
): Promise<string> {
  const file = join(dir, `${job.id}.${attemptId}.tar.gz`);
  const part = file + ".part";
  let left = MAX_WORK;
  const limit = new Transform({
    transform(chunk, _, done) {
      left -= chunk.length;
      if (left < 0) return done(new Error("Recovery archive too large."));
      done(null, chunk);
    },
  });
  // A power cut can leave a repository that git does not read. Then it is all files, also those it ignores.
  const script = `cd "$1"; list=$(mktemp /tmp/files.XXXXXX); trap 'rm -f "$list"' EXIT
git ls-files -co --exclude-standard -z > "$list" || find . -name .git -prune -o ! -type d -print0 > "$list"
tar --ignore-failed-read --exclude=.git -czf - --null -T "$list"`;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await pipeline(
      output(sandbox.command(["sh", "-ec", script, "sh", sandbox.paths.workspace]), signal),
      limit,
      createWriteStream(part, { mode: 0o600 }),
    );
    await rename(part, file);
    return file;
  } catch (error) {
    await rm(part, { force: true }).catch(() => {});
    throw error;
  }
}

/** One attempt's repository: the agent's folder in the sandbox and the supervisor's side of it. */
export class Workspace {
  readonly #mirror: Mirror;
  /** Null: the agent was done before, and only its work is left. */
  readonly #open: (() => Promise<Sandbox>) | null;
  #sandbox: Sandbox | null = null;
  readonly #work: Assignment;
  readonly #credential: (purpose: "read" | "publish") => Promise<GitCredential>;
  readonly #keeper: Keeper;
  readonly #dir: string;
  /** Asked each time: the hub may be away for a while and come back. */
  readonly #lease: { readonly signal: AbortSignal; readonly hurry?: AbortSignal };
  get #signal(): AbortSignal {
    return this.#lease.signal;
  }
  /** How long to wait for the code host. */
  get #patience(): AbortSignal {
    const { signal, hurry } = this.#lease;
    return hurry ? AbortSignal.any([signal, hurry]) : signal;
  }
  readonly #ours: string;
  #start: Start | null = null;
  /** The newest commit of the project's own base branch. A job may name another as its base. */
  #own: string | null = null;
  /** Setup runs on this commit, and the work comes on top. Null: it runs on the work. */
  #under: string | null = null;
  readonly #say: (message: string) => void;
  /** Commits whose large files the host has. */
  readonly #sent: string[] = [];
  readonly #stamped = new Map<string, string>();
  /** Which copy of the repository holds what this attempt started from. */
  #version = 0;
  #checkpoints = 0;
  /** The host said no to a checkpoint. It is not asked again about every one. */
  #declined = false;
  #last = "";
  /** People know of what no commit holds. */
  #warned = false;
  #saved: string | null = null;
  /** What must not leave this machine in the work, as far as the base branch does not have it. */
  #marks: Mark[];
  /** The newest commit without any of it. */
  #clean: string | null = null;
  #leaking: { where: string; from: string } | null = null;
  /** Which of them the host has anyway. Looking takes a while in a large repository. */
  readonly #public = new Map<Mark, Promise<boolean>>();
  /** What stands in saved work where a secret was. */
  readonly #names: Mark[];

  constructor(input: {
    mirror: Mirror;
    open: (() => Promise<Sandbox>) | null;
    assignment: Assignment;
    credential: (purpose: "read" | "publish") => Promise<GitCredential>;
    keeper: Keeper;
    /** The node's folder for work nobody else has. */
    dir: string;
    /** Aborts when the lease is gone. Nothing reaches the host after that. */
    signal: AbortSignal;
    /** Aborts when this machine has no time left to wait for the code host: the hub then takes the work. */
    hurry?: AbortSignal;
    /** Every secret the agent could write into its work. */
    secrets?: Secret[];
    /** Tells people what they should know about this checkout. */
    say?: (message: string) => void;
  }) {
    this.#say = input.say ?? (() => {});
    this.#marks = marksOf(input.secrets ?? []);
    this.#names = [...new Set(this.#marks.map(({ name }) => name))].map((name) => ({
      name,
      forms: [`\${${name}}`],
    }));
    this.#mirror = input.mirror;
    this.#open = input.open;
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

  /** Setup gets secrets, or prepares the judge of the work: then it runs no code that nobody merged. */
  get #guarded(): boolean {
    const { job, environment, repository } = this.#work;
    const secret = environment?.secrets.some((s) => s.scope === "setup");
    return !!repository.setupCommand && (!!job.reviewHeadSha || !!secret);
  }
  /** Setup ran without the job's own work. */
  get setupOnBase(): boolean {
    return this.#under !== null;
  }

  /** The first of these files that the base branch has. No sandbox is needed, and no agent wrote it. */
  async baseFile(paths: string[]): Promise<string | null> {
    const to = this.#guarded ? this.#own! : this.#start!.base;
    for (const path of paths) {
      const text = await this.#mirror.file(to, path);
      if (text !== null) return text;
    }
    return null;
  }

  /** Fetches the repository and what an earlier attempt left, and checks it out for the agent. */
  async prepare(signal: AbortSignal): Promise<Start> {
    const { baseBranch, branch, resumeRef, resumeSha, branchSha } = this.#work.repository;
    const [base, own] = [`refs/heads/${baseBranch}`, `refs/heads/${branch}`];
    const mirror = this.#mirror;
    const host = await this.#host("read");
    const merged = `refs/heads/${this.#work.repository.setupBranch ?? baseBranch}`;
    const names = [base, own, merged, ...(resumeRef ? [resumeRef] : [])];
    const { defaultBranch, refs } = await mirror.look(host, names, signal);
    if (!this.#work.job.readOnly && (branch === baseBranch || branch === defaultBranch))
      throw new JobError(
        `${branch} is the ${branch === defaultBranch ? "default" : "base"} branch. Shift only works on a branch of its own.`,
      );
    if (this.#work.repository.fresh && refs.has(own))
      throw new JobError(`${branch} already exists. Start a new job to use a different branch.`);
    const sample = refs.get(base);
    if (!sample) throw new JobError(`The repository has no branch ${baseBranch}.`);
    if (this.#open && this.#guarded && !refs.has(merged))
      throw new JobError(
        `The repository has no branch ${this.#work.repository.setupBranch}, on which setup runs.`,
      );
    // Someone else may have moved it. What the hub noted is what the agent left.
    const intact = resumeRef && (!resumeSha || refs.get(resumeRef) === resumeSha);
    const wanted = [
      { from: base, name: "base" },
      { from: own, name: "branch" },
      { from: merged, name: "own" },
      ...(intact ? [{ from: resumeRef, name: "resume" }] : []),
    ].filter((r) => refs.has(r.from));
    await mirror.fetch(
      host,
      [
        ...wanted.map((r) => ({ from: r.from, to: `${this.#ours}/${r.name}` })),
        { from: "refs/tags/*", to: `${this.#ours}/tags/*` },
      ],
      sample,
      signal,
    );
    this.#version = mirror.version;
    const found = wanted.map((r) => r.name);
    const at = async (name: string) =>
      found.includes(name) ? mirror.resolve(`${this.#ours}/${name}`) : null;
    await mirror.keep(baseBranch, (await at("base"))!);
    const saved = `${this.#ours}/resume`;
    if (resumeSha && !resumeRef) {
      await this.#fromHub(host, resumeSha, signal);
      found.push("resume");
    } else if (
      resumeRef &&
      (!found.includes("resume") || (resumeSha && (await at("resume")) !== resumeSha))
    ) {
      const why = refs.has(resumeRef)
        ? "Someone changed it on the code host."
        : "The code host no longer has it.";
      if (!resumeSha) throw this.#lost(why);
      // The advertised ref can move during fetch. Accept only the recorded object.
      await mirror
        .point(saved, resumeSha)
        .catch(() => mirror.fetch(host, [{ from: resumeSha, to: saved }], sample, signal))
        .catch((error) => {
          throw error instanceof HostError && error.gone ? this.#lost(why) : error;
        });
      if (!found.includes("resume")) found.push("resume");
      this.#say(`${why} Using the saved commit ${resumeSha.slice(0, 7)}.`);
    }
    // Fetching a missing prerequisite can rebuild the mirror, losing this attempt's other refs.
    if (mirror.version !== this.#version)
      throw new MirrorError("The machine could not read its copy of the repository.");
    const now = await at("branch");
    if ((branchSha || this.#work.repository.shared) && !now)
      throw new JobError(deleted(this.#work.repository));
    const { baseSha } = this.#work.repository;
    const tip = (await at("base"))!;
    const pinned = !!baseSha && (await mirror.contains(tip, baseSha).catch(() => false));
    const start = await chooseStart(mirror, {
      base: pinned ? baseSha : tip,
      branch: now,
      resume: await at("resume"),
      // A commit that is not even here is not on the branch.
      rewound: !!branchSha && !!now && !(await mirror.contains(now, branchSha).catch(() => false)),
    });
    if (this.#work.job.reviewHeadSha && start.start !== this.#work.job.reviewHeadSha)
      throw new JobError(
        "The review commit is no longer on the branch. Refresh the change and run a new review.",
      );
    this.#start = start;
    this.#own = await at("own");
    if (this.#guarded && start.start !== this.#own) this.#under = this.#own;
    this.#sent.push(start.base);
    if (start.branch) this.#sent.push(start.branch);
    if (this.#open) await this.#fill(await this.#open(), signal);
    else if (start.earlier) throw new MovedError(branch);
    return start;
  }
  /** What brings the work into the folder, as `CHECKOUT` and `WORK_ON_TOP` take it. */
  get #begin(): string[] {
    const { start, earlier, undo } = this.#start!;
    return [this.#work.repository.branch, start, earlier ?? "", undo ? "1" : ""];
  }
  /** Checks the work out in an empty sandbox, or only what setup may see of the repository. */
  async #fill(sandbox: Sandbox, signal: AbortSignal): Promise<void> {
    this.#sandbox = sandbox;
    const { baseBranch, branch } = this.#work.repository;
    const mirror = this.#mirror;
    const start = this.#start!;
    const under = this.#under;
    const bundle = `${sandbox.paths.tmp}/repository.bundle`;
    const { stream, done } = mirror.bundle(this.#ours, signal);
    const long = { signal, timeoutMs: 30 * 60_000 };
    await this.#inside('cat > "$1"', [bundle], { stdin: stream, ...long });
    // Git may pack a damaged object without a word. Then it is the sandbox that cannot read it.
    const unread = async (error: Error) => {
      signal.throwIfAborted();
      if (!(await mirror.repair())) throw error;
      throw new MirrorError("The machine could not read its copy of the repository.", {
        cause: error,
      });
    };
    await done.catch(unread);
    await this.#inside(
      PREPARE,
      [bundle, start.base.length === 64 ? "sha256" : "sha1", baseBranch, branch, this.#ours],
      long,
    ).catch(unread);
    await this.#largeFiles([start.start, ...(under ? [under] : [])], signal).catch(
      (error: Error) => {
        signal.throwIfAborted();
        this.#say(`Some Git LFS files are only pointers here: ${error.message}`);
      },
    );
    await (under
      ? this.#inside(CHECKOUT_BASE, [branch, under], long)
      : this.#inside(CHECKOUT, this.#begin, long));
    // Those of the work come with it, and are named then.
    await this.#submodules(signal, under ? () => {} : this.#say);
  }
  /** The next checkpoint would replace what is saved, so without it nothing starts. */
  #lost(why: string): JobError {
    const { resumeSha } = this.#work.repository;
    return new JobError(
      `The saved work${resumeSha ? ` (${resumeSha.slice(0, 7)})` : ""} cannot be opened, so the job stops here and keeps it. ${why} Start a new job with its patch, or bring back what is missing and retry.`,
    );
  }
  async #fromHub(host: Host, sha: string, signal: AbortSignal): Promise<void> {
    // Beside the copy, which another job may make again meanwhile.
    const file = `${this.#mirror.dir}.${randomUUID()}`;
    try {
      await this.#keeper.get(file);
      const ref = `${this.#ours}/resume`;
      if ((await stat(file)).size) await this.#mirror.receive(host, file, sha, ref, signal);
      else
        await this.#mirror
          .point(ref, sha)
          .catch(() => this.#mirror.fetch(host, [{ from: sha, to: ref }], sha, signal));
    } catch (error) {
      signal.throwIfAborted();
      if (isHubError(error) && !isHubError(error, "invalid")) throw error;
      if (error instanceof MirrorError || (error instanceof HostError && !error.gone)) throw error;
      if (this.#mirror.version !== this.#version || diskFailed((error as Error).message))
        throw new MirrorError("The machine could not store the saved work.", { cause: error });
      throw this.#lost(
        error instanceof HostError
          ? "The code host no longer has the commit it was built on."
          : (error as Error).message.slice(-300),
      );
    } finally {
      await rm(file, { force: true });
    }
  }

  /** Where a large file of this job waits that its host did not take. */
  #beside(oid: string): string {
    return join(this.#dir, `${this.#work.job.id}.${oid}`);
  }
  /** The folder for what only this machine has, without what nobody came for. */
  async #folder(): Promise<string> {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    const files = await expire(this.#dir);
    let over = files.reduce((sum, f) => sum + f.size, 0) - KEPT_BYTES;
    if (over <= 0) return this.#dir;
    // Whoever does not know which jobs are over deletes nothing.
    const ended = await this.#keeper
      .ended([...new Set(files.map((f) => f.job))])
      .catch((): string[] => []);
    for (const { path, job, size } of files.toSorted((a, b) => a.at - b.at)) {
      if (over <= 0) break;
      if (!ended.includes(job)) continue;
      await rm(path, { force: true });
      over -= size;
    }
    return this.#dir;
  }

  #lfs(purpose: "read" | "publish"): LfsHost {
    const url = this.#work.repository.cloneUrl;
    if (!/^https?:/.test(url))
      throw new NoLfs("Git LFS needs a repository at an https:// address.");
    return new LfsHost(url, () => this.#credential(purpose), this.#patience);
  }
  async #largeFiles(commits: string[], signal: AbortSignal) {
    const found = await Promise.all(commits.map((commit) => this.#mirror.pointers(commit)));
    const wanted = [...new Map(found.flat().map((pointer) => [pointer.oid, pointer])).values()];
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
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await this.#inside(LARGE_FILES, [], {
      stdin: pack(folder, there, signal),
      signal,
      timeoutMs: 60 * 60_000,
    });
    if (problem) throw new Error(problem);
  }
  /** A large file the agent made, or one that is still on this node. */
  async #largeFile({ oid, size }: Pointer) {
    for (const kept of [join(this.#mirror.dir, OBJECTS, objectPath(oid)), this.#beside(oid)])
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
  async #sendLargeFiles(commit: string) {
    const fresh = await this.#mirror.pointers(commit, this.#sent);
    if (fresh.length) {
      try {
        const { missing } = await sendObjects(this.#lfs("publish"), fresh, (o) =>
          this.#largeFile(o),
        );
        if (missing.length)
          throw new JobError(
            `Missing Git LFS content for ${missing[0]!.oid.slice(0, 12)}. Restore the object and retry.`,
          );
      } catch (error) {
        if (error instanceof NoLfs) throw new JobError(error.message);
        this.#patience.throwIfAborted();
        // What `fetch` says of a connection that never came, broke or stayed silent.
        if (error instanceof TypeError || (error as Error).name === "TimeoutError")
          throw new HostError("The host's Git LFS did not answer.", "", true);
        throw error;
      }
      for (const { oid } of fresh) await rm(this.#beside(oid), { force: true });
    }
    this.#sent.push(commit);
  }

  async #submodules(signal: AbortSignal, say: (message: string) => void) {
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
      say(`The submodule ${path} is empty here. ${why}`);
    }
  }

  /**
   * Runs the setup command on the work as it is, because that says what it needs. Work that was cut
   * off in the middle can break it, so then it runs on the base branch, in a new sandbox, and the
   * work goes back on top. A guarded setup never sees the work.
   */
  async setup(run: () => Promise<void>): Promise<void> {
    const { base, start } = this.#start!;
    try {
      await this.#setup(run);
    } catch (error) {
      if (!(error instanceof JobError) || this.#guarded || start === base) throw error;
      this.#say(
        "The setup command failed on the work so far, so it runs on the base branch. What the work adds to its dependencies may be missing.",
      );
      this.#under = base;
      await this.#sandbox!.destroy();
      await this.#fill(await this.#open!(), this.#signal);
      await this.#setup(run);
    }
  }
  async #setup(run: () => Promise<void>): Promise<void> {
    const under = this.#under;
    const packages = new Packages(this.#sandbox!, this.#mirror.dir, this.#signal);
    await packages.unpack();
    if (!under) await this.#inside(BEFORE_SETUP, []);
    await run();
    if ((under ?? this.#start!.start) === this.#own && !this.#work.environment?.secrets.length)
      await packages.keep();
    if (under) {
      await this.#inside(WORK_ON_TOP, [...this.#begin, under]);
      await this.#submodules(this.#signal, this.#say);
    }
    await this.#inside(AFTER_SETUP, []);
  }

  /**
   * After setup, before the agent: whatever setup left of its own secrets would be the agent's to read.
   * What the base branch has is no secret from it.
   */
  async checkSetup(secrets: Secret[]): Promise<void> {
    const { paths, isolation } = this.#sandbox!;
    let marks = marksOf(secrets);
    for (;;) {
      if (!marks.length) return;
      const { code, stdout } = await this.#sandbox!.run(
        ["sh", "-c", LEFT, "sh", isolation === "container" ? "1" : "", paths.root],
        {
          stdin: marks.flatMap((mark) => mark.forms).join("\n"),
          signal: this.#signal,
          timeoutMs: 10 * 60_000,
        },
      );
      // 2: it could not read something, and went on.
      if (code > 2) throw new JobError("Shift could not look for secrets in what setup left.");
      const found: { path: string; mark: Mark }[] = [];
      // The first name may be cut off, and nobody needs more than a few.
      for (const path of stdout.split("\0").filter(Boolean).slice(-20)) {
        const content = output(this.#sandbox!.command(["cat", path]), this.#signal);
        for (const mark of await search(content, marks)) found.push({ path, mark });
      }
      if (!found.length) {
        if (code === 0) throw new JobError("Shift could not look for secrets in what setup left.");
        return;
      }
      const known = await this.#onHost(found.map(({ mark }) => mark));
      if (!known.size) {
        const where = (path: string) =>
          path.startsWith(`${paths.workspace}/`)
            ? path.slice(paths.workspace.length + 1)
            : path.startsWith(`${paths.home}/`)
              ? `~${path.slice(paths.home.length)}`
              : path;
        const leaks = found.map(({ path, mark }) => ({ path, name: mark.name }));
        throw new JobError(
          `Setup left ${describe(leaks, where)}, where the agent could read it, so the agent did not start. Let the tool read the variable, remove the file at the end of the setup command, or let the agent have the secret too.`,
        );
      }
      marks = marks.filter((mark) => !known.has(mark));
    }
  }
  /** Those that the code host has in the files this work starts from. */
  async #onHost(marks: Mark[]): Promise<Set<Mark>> {
    const { base, branch } = this.#start!;
    const commits = [...new Set([base, this.#own ?? base, branch ?? base])];
    const known = new Set<Mark>();
    for (const mark of new Set(marks)) {
      const asked = this.#public.get(mark) ?? this.#mirror.has(commits, mark);
      this.#public.set(mark, asked);
      if (await asked) known.add(mark);
    }
    return known;
  }

  /** What leaves this machine with `sha` for the first time and holds a secret. */
  async #leaks(sha: string): Promise<{ oid: string; path: string | null; marks: Mark[] }[]> {
    const mirror = this.#mirror;
    const { base, branch } = this.#start!;
    for (;;) {
      if (!this.#marks.length) return [];
      const known = [base, branch, this.#clean].filter((s) => s !== null);
      const held = await mirror.holding(
        sha,
        [...known, `--glob=${this.#ours}/tags/*`],
        this.#marks,
        this.#signal,
      );
      for (const pointer of await mirror.pointers(sha, known)) {
        const content = await this.#largeFile(pointer);
        const marks = content ? await search(content, this.#marks) : [];
        if (marks.length) held.push({ ...(await mirror.pointerOf(sha, pointer)), marks });
      }
      const onHost = await this.#onHost(held.flatMap(({ marks }) => marks));
      if (onHost.size) {
        this.#marks = this.#marks.filter((mark) => !onHost.has(mark));
        continue;
      }
      if (!held.length) this.#clean = sha;
      return held;
    }
  }
  /** Which secrets, and where. The agent's commits after `from` have them. */
  get leaking(): { where: string; from: string } | null {
    return this.#leaking;
  }
  /**
   * The same work as it may be saved. With a secret in it that is one commit of all files, which have
   * the secret's name where its value was: neither the host nor the hub gets the value, and nothing
   * else is lost.
   */
  async #fit(sha: string, name: string): Promise<string> {
    const held = await this.#leaks(sha);
    if (!held.length) {
      this.#leaking = null;
      return sha;
    }
    const mirror = this.#mirror;
    const { base, branch } = this.#start!;
    const from = branch ?? (await mirror.mergeBase(base, sha)) ?? base;
    const where = this.#where(held);
    const { tree, left } = await mirror.without(sha, from, held, this.#marks);
    const lost = left.length ? `. Not saved: ${few(left)}` : "";
    const message = `${DRAFT}\n${REPLACED}${(where + lost).replaceAll("\n", " ")}`;
    const clean = await mirror.commitTree(tree, [from], message);
    if (where !== this.#leaking?.where)
      this.#say(
        [
          `The agent's work has ${where}. Shift pushes nothing that holds a secret, and saves its name in place of its value.`,
          left.length && `Not saved: ${few(left)}. ${await this.archive()}`,
        ]
          .filter(Boolean)
          .join(" "),
      );
    this.#leaking = { where, from };
    if ((await this.#leaks(clean)).length)
      throw new JobError(`Could not take ${where} out of the saved work. ${await this.archive()}`);
    await mirror.point(`${this.#ours}/${name}`, clean);
    return clean;
  }
  /** Tells people of files that went out as Shift saved them, with a name where a secret was. */
  async #sayNames(head: string) {
    const { base, start, earlier, replaced } = this.#start!;
    if (!replaced || !this.#names.length) return;
    const having = (sha: string) => this.#mirror.holding(sha, [base], this.#names, this.#signal);
    const saved = new Set((await having(earlier ?? start)).map(({ oid }) => oid));
    const still = (await having(head)).filter(({ oid, path }) => path && saved.has(oid));
    if (still.length)
      this.#say(
        `The change has ${this.#where(still)} as Shift saved it: with the name in place of the value. Check that before you merge.`,
      );
  }
  #where(held: { path: string | null; marks: Mark[] }[]): string {
    const leaks = held.flatMap(({ path, marks }): Leak[] =>
      marks.map((mark) => ({
        name: mark.name,
        path: path && without(Buffer.from(path), this.#marks).toString(),
      })),
    );
    return describe(leaks);
  }

  async #take(name: string): Promise<string> {
    const { base, branch, start, earlier } = this.#start!;
    const ref = `${this.#ours}/${name}`;
    const folder = `${this.#sandbox!.paths.workspace}/.git`;
    const anyCommit = ["-c", "uploadpack.allowAnySHA1InWant=true"];
    const take = (from: string, to: string) =>
      this.#mirror.take(
        this.#sandbox!.command(["git", ...anyCommit, "upload-pack", "--strict", folder]),
        from,
        to,
        this.#signal,
      );
    const taken = await take(OUT, ref);
    const known = [base, branch, start, earlier].filter((s) => s !== null);
    const { version } = this.#mirror;
    if (version !== this.#version) {
      // The copy was damaged and made again without what this attempt had in it. The agent has it too.
      // Resume commits may only be in the hub. Only the two host refs vouch for LFS content.
      this.#sent.length = branch ? 2 : 1;
      this.#stamped.clear();
      this.#clean = null;
      for (const [i, sha] of known.entries()) await take(sha, `${this.#ours}/known-${i}`);
      this.#version = version;
    }
    // Both a checkpoint and a publication replace the hub's only bundle.
    if (
      earlier &&
      !this.#work.repository.resumeRef &&
      !(await this.#mirror.contains(taken, earlier))
    )
      throw new JobError(
        `Merge shift-earlier-work before replacing the saved work. ${await this.archive()}`,
      );
    const trailers = this.#work.job.trailers ?? [];
    const sha = await this.#mirror.stamp(
      taken,
      [...known, `--glob=${this.#ours}/tags/*`],
      trailers,
      this.#stamped,
    );
    if (sha !== taken) await this.#mirror.point(ref, sha);
    return sha;
  }

  /** Puts all work into a commit and gives what the script printed. */
  async #snapshot(message: string, final: string): Promise<string[]> {
    try {
      const { baseBranch } = this.#work.repository;
      return (
        await this.#inside(COMMIT, [
          message,
          final,
          baseBranch,
          this.#work.repository.shared ? this.#start!.branch! : "",
        ])
      ).split("\n");
    } catch (error) {
      this.#signal.throwIfAborted();
      throw new JobError(`Could not save all the work. ${await this.archive()}`, { cause: error });
    }
  }
  /** Keeps the readable files on this machine and says where. */
  async archive(): Promise<string> {
    try {
      await this.#folder();
      const file = await archive(this.#sandbox!, this.#dir, this.#work, this.#signal);
      return `Ask the machine operator for readable files in ${file} within ${KEPT_DAYS} days.`;
    } catch {
      this.#signal.throwIfAborted();
      return "Could not keep a local copy.";
    }
  }
  /** What the commit does not hold, and where it is. Null: nothing, or only what setup left like that. */
  async #leftOut(said: string[]): Promise<string | null> {
    const named = (what: string) =>
      said.flatMap((line) =>
        line.startsWith(`${what}: `) ? [line.split(" ").slice(2).join(" ")] : [],
      );
    const [files, folders, added] = [named("unread"), named("submodule"), named("added")];
    if (!files.length && !folders.length && !added.length) return null;
    return [
      files.length && `Git could not add ${few(files)}. Everything else is saved.`,
      folders.length &&
        `Work in submodule ${few(folders)} that its own host does not have. Shift saves and publishes only the parent repository.`,
      added.length &&
        `New in a submodule, so not in this change: ${few(added)}. Shift saves and publishes only the parent repository.`,
      await this.archive(),
    ]
      .filter(Boolean)
      .join(" ");
  }

  /**
   * Work that went back to a commit the branch is past would pass for older work at the next start,
   * and what the agent took back would return. So it is saved as the files on top of the branch.
   */
  async #resumable(name: string): Promise<string> {
    const sha = await this.#take(name);
    const { branch } = this.#start!;
    if (
      this.#work.repository.shared ||
      !branch ||
      sha === branch ||
      !(await this.#mirror.contains(branch, sha))
    )
      return sha;
    const { tree } = await this.#mirror.commit(sha);
    const back = await this.#mirror.commitTree(tree, [branch], DRAFT);
    await this.#mirror.point(`${this.#ours}/${name}`, back);
    return back;
  }
  /** From now on these are secrets too. Under a name that is known. */
  hide(more: Secret[]): void {
    this.#marks.push(...marksOf(more));
  }
  /** The secrets a file of the agent has in it. */
  async secretsIn(content: Buffer): Promise<string[]> {
    const found = await search(Readable.from([content]), this.#marks);
    return [...new Set(found.map(({ name }) => name))];
  }
  /** The files as they are in the folder now. */
  files(): Promise<string> {
    return this.#inside(TREE, [], { timeoutMs: 30_000 });
  }
  /** What came on top of the commit with these files. Empty: nothing. Null: there is no such commit. */
  async since(tree: string): Promise<string | null> {
    const { start } = this.#start!;
    if (tree === (await this.tree(start))) return "";
    const from = await this.#mirror.withFiles(start, tree);
    return (
      from &&
      `\`git diff ${from.slice(0, 12)} HEAD\` shows all of it.\n${await this.#mirror.told(from, start)}`
    );
  }
  async tree(head: string | null): Promise<string> {
    return (await this.#mirror.commit(head ?? this.#start!.start)).tree;
  }

  /** The last checkpoint holds every edit. */
  get whole(): boolean {
    return !this.#warned;
  }
  /** Saves the work as it is, or returns null when nothing changed since the last time. */
  async checkpoint(): Promise<{ ref: string; sha: string } | null> {
    if (this.#work.job.reviewHeadSha || !this.#start || !this.#sandbox) return null;
    // Until the agent commits, whoever goes on from here has to hear it too.
    const { replaced } = this.#start;
    const said = await this.#snapshot(DRAFT + (replaced ? `\n${REPLACED}${replaced}` : ""), "");
    const state = said.join("\n");
    if (state === this.#last) return null;
    const left = await this.#leftOut(said);
    if (left && !this.#warned) this.#say(left);
    this.#warned = !!left;
    const sha = await this.#fit(await this.#resumable("checkpoint"), "checkpoint");
    // Nothing yet that the host does not have.
    if (!this.#last && sha === this.#start.start) {
      this.#last = state;
      return null;
    }
    const ref = await this.#save(sha);
    this.#last = state;
    return { ref, sha };
  }
  /** On the code host, or with the hub while the host does not take it, or never may. */
  async #save(sha: string): Promise<string> {
    const { readOnly } = this.#work.job;
    if (!this.#declined && !this.#mirror.silent && !readOnly && !this.#work.repository.patchOnly)
      try {
        await this.#sendLargeFiles(sha);
        // A number is never used twice: the push before may have arrived without us knowing.
        const ref = `refs/lictory-shift/${this.#work.job.id}/${this.#work.generation}/${++this.#checkpoints}`;
        const host = await this.#host("publish");
        if (await this.#mirror.push(host, sha, ref, null, this.#patience, true)) return ref;
      } catch (error) {
        this.#signal.throwIfAborted();
        if (isHubError(error)) throw error;
        this.#declined = error instanceof HostError && error.refused;
        if (this.#lease.hurry?.aborted) this.#mirror.silence();
      }
    await this.#keep(sha, "checkpoint");
    return "hub";
  }
  async #keep(sha: string, name: string) {
    const { base } = this.#start!;
    const file = join(await this.#folder(), `${this.#work.job.id}.${this.#work.attemptId}.bundle`);
    // Git cannot bundle an empty range. Supersede the old bundle with the exact ancestor instead.
    if (await this.#mirror.contains(base, sha)) await writeFile(file, "", { mode: 0o600 });
    else await this.#mirror.save(`${this.#ours}/${name}`, base, file);
    const unsent = await this.#mirror.pointers(sha, this.#sent);
    for (const object of unsent) {
      const content = await this.#largeFile(object);
      if (!content) continue;
      const to = this.#beside(object.oid);
      const part = to + ".part";
      await pipeline(content, new Verified(object), createWriteStream(part, { mode: 0o600 }));
      await rename(part, to);
    }
    const { size } = await stat(file);
    if (size > MAX_WORK)
      throw new Error(
        `The code host does not take this work and its ${Math.ceil(size / 2 ** 20)} MB are too much for the hub. It is on this node in ${file} for ${KEPT_DAYS} days.`,
      );
    await this.#keeper.put({ base, head: sha }, file);
    await rm(file, { force: true });
    if (unsent.length)
      throw new JobError(
        `The host has not confirmed Git LFS file ${unsent[0]!.oid.slice(0, 12)}. The commits are saved. What this machine has of such files is in ${this.#beside("*")} for ${KEPT_DAYS} days.`,
      );
  }

  /** Commits what the agent left uncommitted. False when it stopped in the middle of a merge. */
  async commitRest(message: string): Promise<boolean> {
    if (!this.#sandbox) return true;
    const said = await this.#snapshot(message, "1");
    if (said[0] === "unmerged") return false;
    const setup = said.flatMap((line) => (line.startsWith("setup: ") ? [line.slice(7)] : []));
    if (setup.length)
      this.#say(`Left out, because only the setup command changed it: ${few(setup)}.`);
    const left = await this.#leftOut(said);
    if (left && said.some((line) => /^(?:unread|submodule): /.test(line))) throw new JobError(left);
    if (left && !this.#warned) this.#say(left);
    this.#warned = !!left;
    return true;
  }

  /** Brings the work to the job's branch, and only there. What Shift cannot push goes to the hub. */
  async publish(): Promise<Outcome> {
    const { base, branch } = this.#start!;
    const mirror = this.#mirror;
    const headSha = this.#sandbox
      ? await this.#take("head")
      : (this.#saved ??= await this.#whole());
    // Reparenting a rewritten tree would silently undo the commits the agent dropped.
    if (this.#work.repository.shared && (!branch || !(await mirror.contains(headSha, branch))))
      throw new JobError(
        "The agent rewrote the pull request. Retry and add commits to the original branch.",
      );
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
    const held = await this.#leaks(headSha);
    if (held.length) throw new LeakError(`Not pushed, because the work has ${this.#where(held)}.`);
    const none = { pushed: null, headSha };
    const { patchOnly, resumeSha } = this.#work.repository;
    if (patchOnly) {
      // An earlier attempt may have left a change, which people must not take for this one.
      if (!files.length && !resumeSha) return { publication: "none", ...none };
      if (files.length && this.#sandbox) await this.#keep(headSha, "head");
      await this.#sayNames(headSha);
      return {
        publication: files.length ? "kept" : "emptied",
        headSha,
        pushed: { branch: this.#work.repository.branch, headSha, files },
      };
    }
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
    await this.#sendLargeFiles(headSha);
    // A checkpoint can carry a gitlink whose commit stayed in the previous sandbox.
    if (this.#sandbox)
      for (const path of await mirror.movedSubmodules(branch ?? fork, headSha)) {
        const checked = await this.#inside(
          'if [ -e "$1/.git" ] && [ "$(git -C "$1" rev-parse HEAD)" = "$(git rev-parse "HEAD:$1")" ]; then echo yes; fi',
          [path],
        );
        if (!checked)
          throw new JobError(
            `Cannot check the new commit of submodule ${path}. Check it out from its host and retry.`,
          );
      }
    await this.#push(headSha);
    await this.#sayNames(headSha);
    return {
      publication: headSha === branch ? "unchanged" : "updated",
      headSha,
      pushed: { branch: this.#work.repository.branch, headSha, files },
    };
  }
  /** Saved work, with a commit of its own for what the agent had not committed. */
  async #whole(): Promise<string> {
    const { start, undo } = this.#start!;
    if (!undo) return start;
    const { tree, parents } = await this.#mirror.commit(start);
    return this.#mirror.commitTree(tree, parents, this.#message);
  }
  /** For a commit nobody wrote one for. */
  get #message(): string {
    const { title, trailers = [] } = this.#work.job;
    return [title, trailers.join("\n")].join("\n\n").trim();
  }
  async #push(sha: string) {
    const { branch } = this.#start!;
    const name = this.#work.repository.branch;
    // Asking for the credential is also the last look at the lease.
    const host = await this.#host("publish");
    const ref = `refs/heads/${name}`;
    const { defaultBranch, refs } = await this.#mirror.look(host, [ref], this.#patience);
    const now = refs.get(ref) ?? null;
    if (sha === branch) {
      // Nothing to bring, and others may have added to it. But it has to be there.
      if (now === sha) return;
      const to = `${this.#ours}/now`;
      if (now) await this.#mirror.fetch(host, [{ from: ref, to }], sha, this.#patience);
      if (now && (await this.#mirror.contains(to, sha))) return;
      // An unchanged turn made no checkpoint. A person's retry still needs the deleted tip.
      if (!now && this.#sandbox) await this.#keep(sha, "head");
      throw now ? new MovedError(name) : new JobError(deleted(this.#work.repository));
    }
    if (name === defaultBranch)
      throw new JobError(`${name} became the default branch. Choose another branch for the job.`);
    if (!(await this.#mirror.push(host, sha, ref, branch, this.#patience)))
      throw branch && !now ? new JobError(deleted(this.#work.repository)) : new MovedError(name);
  }
  /** Goes on where a killed run of the node stopped: with its sandbox, only to save the work. */
  async takeUp(sandbox: Sandbox, start: Start): Promise<void> {
    this.#sandbox = sandbox;
    this.#start = start;
    this.#sent.push(...[start.base, start.branch].filter((s) => s !== null));
    // How far the killed run counted nobody knows.
    this.#checkpoints = Math.floor(Date.now() / 1000);
    const commits = [start.base, start.branch, start.start, start.earlier].filter(
      (s) => s !== null,
    );
    // Otherwise the agent's repository has them.
    const whole = await this.#mirror.takeUp(commits);
    this.#version = whole ? this.#mirror.version : -1;
  }
  /** Has the hub keep the finished work, for a person or a later attempt to publish. */
  async keep(): Promise<void> {
    if (!this.#sandbox) return;
    await this.#keep(await this.#fit(await this.#resumable("head"), "head"), "head");
  }

  /** The whole change up to `head`, for people to read. */
  async change(
    head: string,
  ): Promise<
    Pick<JobDiff, "files" | "truncated"> & { base: string; head: string; patch: string | null }
  > {
    const { base } = this.#start!;
    const fork = (await this.#mirror.mergeBase(base, head)) ?? base;
    const { files, truncated } = await this.#mirror.diff(fork, head);
    const patch = files.length ? await this.#mirror.patch(fork, head, this.#work.job.title) : null;
    const { job, repository } = this.#work;
    if (repository.shared) {
      const own = job.trailers?.filter((line) => line.startsWith("Shift-Job: ")) ?? [];
      const touched = await this.#mirror.touched(fork, head, [...own, UNCOMMITTED]);
      for (const file of files)
        if (touched.has(file.path) || (file.previousPath && touched.has(file.previousPath)))
          file.byAgent = true;
    }
    return { base: fork, head, files, truncated, patch };
  }

  async forget(): Promise<void> {
    await this.#mirror.forget(this.#ours);
  }
}
