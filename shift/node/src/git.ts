import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, readdir, rm, stat, utimes } from "node:fs/promises";
import { renameSync } from "node:fs";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { MAX_PATCH } from "@lictory/shift-contracts/node-protocol";
import { diffLimits, type DiffFile } from "@lictory/shift-contracts/work";
import { plainEnvironment } from "./environment.ts";
import { search, without, type Mark } from "./leaks.ts";
import { INCOMING, MAX_POINTER, readPointer, type Pointer } from "./pointer.ts";
import { killGroup, must, output, run, TooSlow, type RunOptions, type RunResult } from "./proc.ts";

export type GitCredential = { username: string; password: string } | null;
/** The repository on its host, as one attempt reaches it. */
export type Host = { url: string; credential: GitCredential };
/** Marks a checkpoint commit that only holds uncommitted work. */
export const UNCOMMITTED = "Shift-Checkpoint: uncommitted";
/** And one in which Shift wrote the names of secrets where their values were. */
export const REPLACED = "Shift-Replaced: ";
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
export const authorization = (c: NonNullable<GitCredential>) =>
  `Basic ${Buffer.from(`${c.username}:${c.password}`).toString("base64")}`;

/** What one look into a sandbox may bring. Hosts take less in one push. */
const MAX_TAKE = 4 * 2 ** 30;
/** Names of new objects to look through, about 800,000. */
const MAX_NAMES = 32 * 2 ** 20;
/** A larger file is not changed in memory. */
const MAX_EDIT = 64 * 2 ** 20;

/** This machine's copy, or the disk it is on, is to blame: neither the code host nor the job. */
export class MirrorError extends Error {}
/** What the system says when a disk takes nothing more. A host's own words begin with `remote:`. */
export const diskFailed = (said: string) =>
  /^(?!remote:).*(?:no space left on device|disk quota exceeded|read-only file system|input\/output error)/im.test(
    said,
  );

/** The code host did not do what was asked. */
export class HostError extends Error {
  /** It answered no, and would again. Otherwise it is away, and trying later helps. */
  readonly refused: boolean;
  /** It has no such commit any more. */
  readonly gone: boolean;
  /** It took the question and did not answer. Asking again at once costs the same time again. */
  readonly silent: boolean;
  constructor(message: string, said = "", silent = false) {
    const lines = said.split("\n").filter((line) => !line.startsWith("! ["));
    // Git's own line names commits and refs. It helps only when the host gave no reason.
    super([message, lines.join("\n").trim() || said].filter(Boolean).join(" "));
    this.silent = silent;
    this.refused =
      /\[remote rejected\]|returned error: (?:40[134]|413)|terminal prompts disabled|could not read Username|Authentication failed|not found/i.test(
        said,
      );
    this.gone = /not our ref|unadvertised object|couldn't find remote ref/i.test(said);
  }
}
/** What git printed, without its own lines around what the host said. */
const saying = (stderr: string, max: number) =>
  stderr
    .split("\n")
    .map((line) => line.replace(/^remote: ?/, "").trim())
    .filter((line) => line && !/^(?:To |error: failed to push some refs)/.test(line))
    .join("\n")
    .slice(-max);

const SILENT_MS = 5 * 60_000;
/** A line that is slow but moves may take this long for a large repository. */
const TRANSFER_MS = 6 * 60 * 60_000;
/**
 * How much longer than for a question a host may be silent over a transfer. It checks what it got or
 * packs what it sends meanwhile, and the few bytes git says then are too few for curl to count.
 */
const PATIENCE = 5;
/** The base branches of earlier jobs. The next one downloads only what is new since then. */
const KEEP = "refs/keep";

export type Remote = { defaultBranch: string | null; refs: Map<string, string> };
export type Commit = {
  parents: string[];
  tree: string;
  uncommitted: boolean;
  /** Which secrets are only names in it, because Shift took their values out. */
  replaced: string | null;
};
/**
 * A bare copy of one repository that only the supervisor touches. What agents write reaches it as
 * objects through git's transport, never as configuration, hooks or files.
 */
export class Mirror {
  readonly dir: string;
  users = 0;
  /** Counts how often it was made again. What an attempt had in it before is then gone. */
  version = 0;
  #sample = "";
  #retired = 0;
  /** Fetches wait for each other: the first may find the copy damaged and make it again. */
  #turn: Promise<unknown> = Promise.resolve();
  readonly #maxTake: number;
  readonly #silenceSeconds: number;
  /** Until then nobody has to wait for the host to find out that it is silent. */
  #silentUntil = 0;

  constructor(dir: string, { maxTake = MAX_TAKE, silenceSeconds = 60 } = {}) {
    this.dir = dir;
    this.#maxTake = maxTake;
    this.#silenceSeconds = silenceSeconds;
  }
  /** The host did not answer a while ago. What can go elsewhere does. */
  get silent(): boolean {
    return performance.now() < this.#silentUntil;
  }
  silence(): void {
    this.#silentUntil = performance.now() + SILENT_MS;
  }
  #alone<T>(work: () => Promise<T>): Promise<T> {
    const mine = this.#turn.then(work);
    this.#turn = mine.catch(() => {});
    return mine;
  }

  /** Git reads no settings but these. The credential is in the environment of this one process. */
  #options(host: Host | null, protocols: string, extra: RunOptions, patience = 1): RunOptions {
    if (host && !/^(https?|file):\/\/[^\s]+$/.test(host.url))
      throw new Error("The repository address must start with https:// or file://.");
    const settings: [string, string][] = [
      ["core.hooksPath", "/dev/null"],
      ["core.fsmonitor", "false"],
      ["credential.helper", ""],
      ["gc.auto", "0"],
      ["maintenance.auto", "false"],
      ["protocol.version", "2"],
      ["push.followTags", "false"],
      ["submodule.recurse", "false"],
      ["safe.directory", "*"],
      // A few large files that resemble each other would otherwise take all of the machine's memory.
      ["core.bigFileThreshold", "16m"],
      ["pack.windowMemory", "64m"],
      ["pack.threads", "2"],
      // For a host that takes the request and says nothing.
      ["http.lowSpeedLimit", "1"],
      ["http.lowSpeedTime", String(this.#silenceSeconds * patience)],
      ...(host?.credential
        ? [
            [
              `http.${host.url}.extraHeader`,
              `Authorization: ${authorization(host.credential)}`,
            ] as [string, string],
            // It is for this address and no other.
            ["http.followRedirects", "false"] as [string, string],
          ]
        : []),
    ];
    return {
      cwd: this.dir,
      timeoutMs: 30 * 60_000,
      ...extra,
      env: {
        ...plainEnvironment(),
        LC_ALL: "C",
        HOME: this.dir,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "",
        SSH_ASKPASS: "",
        GIT_ALLOW_PROTOCOL: protocols,
        GIT_CONFIG_COUNT: String(settings.length),
        ...Object.fromEntries(
          settings.flatMap(([key, value], i) => [
            [`GIT_CONFIG_KEY_${i}`, key],
            [`GIT_CONFIG_VALUE_${i}`, value],
          ]),
        ),
      },
    };
  }
  #git(args: string[], extra: RunOptions = {}): Promise<string> {
    return must(["git", ...args], this.#options(null, "", extra));
  }
  async #remote(args: string[], host: Host, extra: RunOptions, patience = 1): Promise<RunResult> {
    const result = await run(
      ["git", ...args],
      this.#options(host, "https:http:file", { timeoutMs: TRANSFER_MS, ...extra }, patience),
    ).catch((error) => {
      if (error instanceof TooSlow) return null;
      throw error;
    });
    if (result?.code === 0) this.#silentUntil = 0;
    // What the host itself says begins with `remote:`.
    else if (
      !result ||
      /^(?!remote:).*(?:Operation too slow|onnection timed out)/m.test(result.stderr)
    ) {
      extra.signal?.throwIfAborted();
      this.silence();
      throw new HostError("The code host did not answer.", "", true);
    }
    return result;
  }

  /** What the host has now: the default branch and those of `names` that exist. */
  async look(host: Host, names: string[], signal: AbortSignal): Promise<Remote> {
    const result = await this.#remote(
      ["ls-remote", "--symref", "--", host.url, "HEAD", ...names],
      host,
      { signal, timeoutMs: 120_000, cwd: "/" },
    );
    if (result.code !== 0)
      throw new HostError("Cannot read the repository.", saying(result.stderr, 600));
    const refs = new Map<string, string>();
    let defaultBranch: string | null = null;
    for (const line of result.stdout.split("\n")) {
      const [value, name] = line.split("\t");
      if (!value || !name) continue;
      if (name === "HEAD" && value.startsWith("ref: refs/heads/"))
        defaultBranch = value.slice("ref: refs/heads/".length);
      // Patterns match the end of a name, so a branch called `x/refs/heads/main` answers too.
      else if (names.includes(name) && SHA.test(value)) refs.set(name, value);
    }
    return { defaultBranch, refs };
  }

  async #make(sample: string, replace = false) {
    const exists = await stat(this.dir).catch(() => null);
    if (!replace && exists && (await stat(join(this.dir, "HEAD")).catch(() => null))) {
      this.#sample = sample;
      return;
    }
    const fresh = `${this.dir}.new`;
    await rm(fresh, { recursive: true, force: true });
    await mkdir(fresh, { recursive: true, mode: 0o700 });
    const format = sample.length === 64 ? "sha256" : "sha1";
    await this.#git(["init", "--quiet", "--bare", `--object-format=${format}`, "."], {
      cwd: fresh,
    });
    // No yield between the renames. Processes already inside keep their working directory.
    if (exists) renameSync(this.dir, this.dir + ".old" + ++this.#retired);
    renameSync(fresh, this.dir);
    if (exists) this.version++;
    this.#sample = sample;
  }

  /** `said` names files of this copy when git could not read them. The agent may have written it, too. */
  async #damaged(said: string) {
    try {
      await this.#git(["for-each-ref", "--format=%(objecttype)"]);
      if (said.includes("./objects/")) await this.#git(["fsck", "--no-dangling"]);
      return false;
    } catch {
      return true;
    }
  }

  /** Brings refs of the host here, each under a name of ours. */
  fetch(
    host: Host,
    refs: { from: string; to: string }[],
    sample: string,
    signal: AbortSignal,
  ): Promise<void> {
    return this.#alone(() => this.#fetch(host, refs, sample, signal)).catch((error) => {
      signal.throwIfAborted();
      if (error instanceof HostError) throw error;
      throw new MirrorError("The machine could not prepare its copy of the repository.", {
        cause: error,
      });
    });
  }
  async #fetch(
    host: Host,
    refs: { from: string; to: string }[],
    sample: string,
    signal: AbortSignal,
  ): Promise<void> {
    const args = [
      "fetch",
      "--quiet",
      "--force",
      "--no-write-fetch-head",
      "--no-tags",
      "--no-recurse-submodules",
      "--",
      host.url,
      ...refs.map((r) => `+${r.from}:${r.to}`),
    ];
    signal.throwIfAborted();
    if (!this.#sample) await this.#make(sample);
    let result = await this.#remote(args, host, { signal }, PATIENCE);
    if (result.code !== 0 && (await this.#damaged(result.stderr))) {
      signal.throwIfAborted();
      await this.#make(sample, true);
      result = await this.#remote(args, host, { signal }, PATIENCE);
    }
    if (result.code !== 0) {
      if (diskFailed(result.stderr)) throw new Error(result.stderr.trim().slice(-600));
      throw new HostError("Cannot fetch the repository.", saying(result.stderr, 600));
    }
    await utimes(this.dir, new Date(), new Date());
  }
  /** Keeps a branch's history here after the attempt that fetched it. */
  async keep(branch: string, sha: string): Promise<void> {
    await this.#git(["update-ref", `${KEEP}/${branch}`, sha]).catch(async () => {
      // `release` was a branch once, and now there is `release/2`.
      await this.forget(KEEP);
      await this.#git(["update-ref", `${KEEP}/${branch}`, sha]);
    });
  }

  /** Its next user gets a fresh copy if objects in this one cannot be read. False: all can. */
  repair(): Promise<boolean> {
    return this.#alone(async () => {
      const damaged = await this.#damaged("./objects/");
      if (damaged) await this.#make(this.#sample, true);
      return damaged;
    });
  }

  /**
   * Takes one ref, or a commit by its name, out of a sandbox. The other side is hostile: only checked
   * objects come through.
   */
  async take(command: string[], from: string, to: string, signal: AbortSignal): Promise<string> {
    // `ext` splits at spaces and knows `%` escapes.
    const words = command.map((w) => w.replaceAll("%", "%%").replaceAll(" ", "% "));
    const fetch = () =>
      must(
        [
          "sh",
          "-c",
          // In blocks of 512 bytes. An agent could send without end and fill the machine's disk.
          'ulimit -f "$0" && exec "$@"',
          String(Math.ceil(this.#maxTake / 512)),
          "git",
          "-c",
          "fetch.fsckObjects=true",
          "fetch",
          "--quiet",
          "--force",
          "--no-tags",
          "--no-write-fetch-head",
          "--no-recurse-submodules",
          "--",
          `ext::${words.join(" ")}`,
          `+${from}:${to}`,
        ],
        this.#options(null, "ext", { signal, timeoutMs: 10 * 60_000 }),
      );
    const { version } = this;
    await fetch()
      .catch(async (error: Error) => {
        signal.throwIfAborted();
        const repaired = await this.#alone(async () => {
          if (version !== this.version) return true;
          if (!this.#sample || !(await this.#damaged(error.message))) return false;
          await this.#make(this.#sample, true);
          return true;
        });
        if (!repaired) throw error;
        await fetch();
      })
      .catch((error: Error) => {
        signal.throwIfAborted();
        throw new MirrorError("The machine could not read the agent's work.", { cause: error });
      });
    return this.resolve(to);
  }

  async resolve(ref: string): Promise<string> {
    return (await this.#git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).trim();
  }
  /** A small text file of a commit. Null: it has none there. */
  file(ref: string, path: string): Promise<string | null> {
    return this.#git(["cat-file", "blob", `${ref}:${path}`], { keepBytes: 256 * 1024 }).catch(
      () => null,
    );
  }
  async commit(sha: string): Promise<Commit> {
    const [parents = "", tree = "", body = ""] = (
      await this.#git(["show", "--no-patch", "--format=%P%x00%T%x00%B", sha])
    ).split("\0");
    return {
      parents: parents.split(" ").filter(Boolean),
      tree,
      uncommitted: body.split("\n").includes(UNCOMMITTED),
      replaced: body.match(new RegExp(`^${REPLACED}(.*)$`, "m"))?.[1] ?? null,
    };
  }
  /** The newest commit up to `head` with exactly these files. */
  async withFiles(head: string, tree: string): Promise<string | null> {
    const log = await this.#git(["log", "-n", "1000", "--format=%T %H", head]);
    const line = log.split("\n").find((one) => one.startsWith(tree + " "));
    return line?.slice(tree.length + 1) ?? null;
  }
  /** The commits and files between two commits, in few words. */
  async told(from: string, to: string): Promise<string> {
    const between = `${from}..${to}`;
    const commits = await this.#git(["log", "-n", "30", "--format=%h %an: %s", between]);
    const plain = ["--no-ext-diff", "--no-textconv"];
    const files = await this.#git(["diff", ...plain, "--stat=100", "--stat-count=60", between]);
    return `${commits}\n${files}`.trim();
  }
  async contains(descendant: string, ancestor: string): Promise<boolean> {
    const { code, stderr } = await run(
      ["git", "merge-base", "--is-ancestor", ancestor, descendant],
      this.#options(null, "", {}),
    );
    if (code > 1) throw new Error(stderr.trim());
    return code === 0;
  }
  /** Null when the two share no history. */
  async mergeBase(a: string, b: string): Promise<string | null> {
    const { code, stdout, stderr } = await run(
      ["git", "merge-base", a, b],
      this.#options(null, "", {}),
    );
    if (code > 1) throw new Error(stderr.trim());
    return code === 0 ? stdout.trim() : null;
  }
  /** Every path a change touches. A rename counts as both of its paths. */
  async files(from: string, to: string): Promise<string[]> {
    const names = await this.#git(
      [
        "diff",
        "--name-only",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        "--ignore-submodules=none",
        "-z",
        from,
        to,
        "--",
      ],
      { keepBytes: 64 * 1024 * 1024 },
    );
    return names.split("\0").filter(Boolean);
  }

  /** The files of the commits after `from` whose message has one of these lines. */
  async touched(from: string, to: string, lines: string[]): Promise<Set<string>> {
    const names = await this.#git(
      ["log", "--format=", "-c", "--name-only", "--no-renames", "--no-ext-diff", "-z"]
        .concat("--fixed-strings", ...lines.map((line) => `--grep=${line}`))
        .concat(`${from}..${to}`, "--"),
      { keepBytes: 64 * 1024 * 1024 },
    );
    return new Set(names.split("\0").map((name) => name.replace(/^\n+/, "")));
  }

  /** Git LFS pointers: all of a commit's files, or with `known` those in history that is new since then. */
  async pointers(sha: string, known?: string[]): Promise<Pointer[]> {
    const big = { keepBytes: 256 * 1024 * 1024 };
    // Without this word a file that looks like one is only that, as in a test or an example.
    const [lfs, where] = ["filter=lfs", ["--", ":(glob)**/.gitattributes"]];
    const used = await run(
      ["git", "grep", "--quiet", lfs, sha, ...where],
      this.#options(null, "", {}),
    );
    if (used.code !== 0) {
      const passing = known && ["log", "--format=%h", `-S${lfs}`, sha, "--not", ...known, ...where];
      if (!passing || !(await this.#git(passing))) return [];
    }
    let blobs: string[];
    if (known) {
      const names = await this.#git(
        ["rev-list", "--objects", "--no-object-names", sha, "--not", ...known],
        { keepBytes: MAX_NAMES },
      );
      if (names.length >= MAX_NAMES)
        throw new Error("The work has more new files in its history than Shift can look through.");
      const sizes = await this.#git(
        ["cat-file", "--batch-check=%(objecttype) %(objectsize) %(objectname)"],
        { ...big, stdin: names },
      );
      blobs = sizes
        .split("\n")
        .map((line) => line.split(" "))
        .filter(([type, size]) => type === "blob" && Number(size) <= MAX_POINTER)
        .map(([, , name]) => name!);
    } else {
      const files = await this.#git(
        ["ls-tree", "-r", "-z", "--format=%(objectsize) %(objectname)", sha],
        big,
      );
      blobs = files
        .split("\0")
        .map((line) => line.trim().split(" "))
        .filter(([size]) => size && Number(size) <= MAX_POINTER)
        .map(([, name]) => name!);
    }
    const found = new Map<string, Pointer>();
    const unique = [...new Set(blobs)];
    for (let i = 0; i < unique.length; i += 5000) {
      const texts = await this.#git(["cat-file", "--batch=%(objectsize)"], {
        ...big,
        encoding: "latin1",
        stdin: unique.slice(i, i + 5000).join("\n"),
      });
      // By the lengths git gives. What an agent wrote in between may look like anything.
      for (let at = 0; at < texts.length;) {
        const line = texts.indexOf("\n", at);
        const end = line + 1 + Number(texts.slice(at, line));
        if (!(end > at)) throw new Error("Git's list of files makes no sense.");
        const pointer = readPointer(texts.slice(line + 1, end));
        if (pointer) found.set(pointer.oid, pointer);
        at = end + 1;
      }
    }
    return [...found.values()];
  }
  /** What only `sha` brings of commits, folders and files, by its hash, with a path where it has one. */
  async #fresh(sha: string, known: string[]): Promise<Map<string, string>> {
    const names = await this.#git(["rev-list", "--objects", sha, "--not", ...known], {
      keepBytes: MAX_NAMES * 2,
      encoding: "latin1",
    });
    if (names.length >= MAX_NAMES * 2)
      throw new Error("The work has more new files in its history than Shift can look through.");
    return new Map(
      names
        .split("\n")
        .filter(Boolean)
        .map((line) => [
          line.split(" ", 1)[0]!,
          Buffer.from(line.split(" ").slice(1).join(" "), "latin1").toString(),
        ]),
    );
  }
  /** The files and other objects that only `sha` brings and that hold one of these. */
  async holding(
    sha: string,
    known: string[],
    marks: Mark[],
    signal: AbortSignal,
  ): Promise<{ oid: string; path: string | null; marks: Mark[] }[]> {
    const fresh = await this.#fresh(sha, known);
    const { env, cwd } = this.#options(null, "", {});
    const look = async (oids: string[]): Promise<Awaited<ReturnType<Mirror["holding"]>>> => {
      if (!oids.length) return [];
      const objects = output(
        ["git", "-C", cwd!, "cat-file", "--batch", "--buffer"],
        signal,
        env,
        oids.join("\n"),
      );
      const found = await search(objects, marks);
      if (!found.length) return [];
      if (oids.length === 1)
        return [{ oid: oids[0]!, path: fresh.get(oids[0]!) || null, marks: found }];
      const half = oids.length >> 1;
      return [...(await look(oids.slice(0, half))), ...(await look(oids.slice(half)))];
    };
    return look([...fresh.keys()]);
  }
  /** The file of a commit that stands for a large one. */
  async pointerOf(sha: string, { oid, size }: Pointer): Promise<{ oid: string; path: string }> {
    const stdin = `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${size}\n`;
    const pointer = (await this.#git(["hash-object", "--stdin"], { stdin })).trim();
    const files = await this.#git(["ls-tree", "-r", "-z", sha], { keepBytes: 256 * 2 ** 20 });
    const found = files.split("\0").find((line) => line.includes(` ${pointer}\t`));
    return {
      oid: pointer,
      path: found?.slice(found.indexOf("\t") + 1) ?? `Git LFS file ${oid.slice(0, 12)}`,
    };
  }
  /** Whether the files of one of these commits have it already. */
  async has(commits: string[], { forms }: Mark): Promise<boolean> {
    const { code, stderr } = await run(
      ["git", "grep", "--quiet", "--text", "--fixed-strings", "-f", "-", ...commits, "--"],
      this.#options(null, "", { stdin: forms.join("\n") }),
    );
    if (code > 1) throw new Error(stderr.trim());
    return code === 0;
  }
  /** The files of a commit with names in place of these. One that cannot be changed stays as `before` has it. */
  async without(
    sha: string,
    before: string,
    held: { oid: string }[],
    marks: Mark[],
  ): Promise<{ tree: string; left: string[] }> {
    const index = join(this.dir, `index-${randomUUID()}`);
    const { env, ...options } = this.#options(null, "", {});
    const inIndex = (args: string[], more: RunOptions = {}) =>
      must(["git", ...args], { ...options, ...more, env: { ...env, GIT_INDEX_FILE: index } });
    const oids = new Set(held.map(({ oid }) => oid));
    const files = await this.#git(["ls-tree", "-r", "-z", "--long", sha], {
      keepBytes: 256 * 2 ** 20,
      encoding: "latin1",
    });
    const left: string[] = [];
    const changes: string[] = [];
    const keep = async (oid: string, path: string) => {
      left.push(without(Buffer.from(path, "latin1"), marks).toString());
      const [old] = (
        await this.#git(
          [
            "--literal-pathspecs",
            "ls-tree",
            "-z",
            before,
            "--",
            Buffer.from(path, "latin1").toString(),
          ],
          { encoding: "latin1" },
        )
      ).split("\0");
      const [mode, type, was] = old!.split("\t", 1)[0]!.split(" ");
      changes.push(
        `${type === "blob" ? `${mode} ${was}` : `0 ${"0".repeat(oid.length)}`}\t${path}\0`,
      );
    };
    for (const line of files.split("\0").filter(Boolean)) {
      const tab = line.indexOf("\t");
      const [mode, , oid, size] = line.slice(0, tab).split(/ +/) as [
        string,
        string,
        string,
        string,
      ];
      const path = line.slice(tab + 1);
      const named = Buffer.from(path, "latin1");
      const secret = !without(named, marks).equals(named);
      if (!secret && !oids.has(oid)) continue;
      const pointer =
        Number(size) <= MAX_POINTER &&
        readPointer(await this.#git(["cat-file", "blob", oid], { encoding: "latin1" }));
      if (secret || pointer || Number(size) > MAX_EDIT) {
        await keep(oid, path);
        continue;
      }
      const content = await this.#git(["cat-file", "blob", oid], {
        encoding: "latin1",
        keepBytes: MAX_EDIT + 1,
      });
      // Another length would break a database or a program.
      if (content.includes("\0")) {
        await keep(oid, path);
        continue;
      }
      const clean = await this.#git(["hash-object", "-w", "--stdin"], {
        stdin: without(Buffer.from(content, "latin1"), marks),
      });
      changes.push(`${mode} ${clean.trim()}\t${path}\0`);
    }
    try {
      await inIndex(["read-tree", sha]);
      await inIndex(["update-index", "-z", "--index-info"], {
        stdin: Buffer.from(changes.join(""), "latin1"),
      });
      return { tree: (await inIndex(["write-tree"])).trim(), left };
    } finally {
      await rm(index, { force: true });
    }
  }
  /** Submodules a change points to another commit. */
  async movedSubmodules(from: string, to: string): Promise<string[]> {
    const raw = await this.#git(
      [
        "diff",
        "--raw",
        "--no-renames",
        "--no-ext-diff",
        "--ignore-submodules=none",
        "-z",
        from,
        to,
        "--",
      ],
      { keepBytes: 64 * 1024 * 1024 },
    );
    return [...raw.matchAll(/:\d+ 160000 \S+ \S+ [AMT]\0([^\0]+)\0/g)].map((m) => m[1]!);
  }

  /** The change between two commits, file by file. */
  async diff(from: string, to: string): Promise<{ files: DiffFile[]; truncated: boolean }> {
    const show = (args: string[], keepBytes: number, more: string[] = []) =>
      this.#git(
        [
          "diff",
          "--find-renames",
          "--no-ext-diff",
          "--no-textconv",
          "--no-color",
          "--ignore-submodules=none",
          ...args,
          from,
          to,
          "--",
          ...more,
        ],
        { keepBytes },
      );
    const big = 64 * 2 ** 20;
    const raw = (await show(["--raw", "-z"], big)).split("\0");
    const counts = (await show(["--numstat", "-z"], big)).split("\0");
    const files: DiffFile[] = [];
    // Both lists have the same order. A rename has its two paths in fields of their own.
    for (let i = 0, k = 0; raw[i];) {
      const kind = raw[i++]!.split(" ")[4]![0]!;
      const previousPath = kind === "R" ? raw[i++]! : undefined;
      const path = raw[i++]!;
      const [added = "", removed = ""] = counts[k++]!.split("\t");
      if (previousPath !== undefined) k += 2;
      const binary = added === "-";
      files.push({
        path,
        ...(previousPath !== undefined && { previousPath }),
        status: { A: "added", D: "deleted", R: "renamed" }[kind] ?? "modified",
        additions: Number(added) || 0,
        deletions: Number(removed) || 0,
        patch: null,
        ...(binary && { binary: true as const }),
      } as DiffFile);
    }
    let truncated = files.length > diffLimits.files;
    files.length = Math.min(files.length, diffLimits.files);
    const wanted = files.filter((f) => !f.binary && f.additions + f.deletions <= 20_000);
    if (wanted.length < files.filter((f) => !f.binary).length) truncated = true;
    let room: number = diffLimits.totalBytes;
    const read = async (some: typeof wanted): Promise<void> => {
      const text = await show(
        ["--patch"],
        big,
        some.flatMap((f) => [f.previousPath ?? [], f.path].flat().map((p) => `:(literal)${p}`)),
      );
      // Every line of content begins with a sign, so only git's own headers begin like this.
      const patches = text.split(/^(?=diff --git )/m).filter(Boolean);
      // A file that became a link has two.
      if (some.length === 1) patches.splice(0, patches.length, patches.join(""));
      else if (patches.length !== some.length) {
        for (const file of some) if (room > 0) await read([file]);
        return;
      }
      for (const [n, patch] of patches.entries()) {
        if (patch.length > diffLimits.fileBytes || patch.length > room) continue;
        room -= patch.length;
        some[n]!.patch = patch;
      }
    };
    for (let i = 0; i < wanted.length && room > 0; i += 200) await read(wanted.slice(i, i + 200));
    if (wanted.some((f) => f.patch === null)) truncated = true;
    return { files, truncated };
  }
  /**
   * The same as a mailbox for `git am`, one character per byte: commit by commit, or as one when
   * there are merges, which a mailbox cannot hold. Null when it is too large.
   */
  async patch(from: string, to: string, title: string): Promise<string | null> {
    const merges = await this.#git(["rev-list", "--merges", "--count", `${from}..${to}`]);
    const tip = Number(merges) ? await this.commitTree(`${to}^{tree}`, [from], title) : to;
    const text = await this.#git(
      ["format-patch", "--stdout", "--binary", "--full-index", "--no-ext-diff", `${from}..${tip}`],
      { keepBytes: MAX_PATCH + 1, encoding: "latin1" },
    );
    return text.length > MAX_PATCH ? null : text;
  }

  async commitTree(tree: string, parents: string[], message: string): Promise<string> {
    const person = { NAME: "Lictory Shift", EMAIL: "shift@users.noreply.invalid" };
    const { env, ...options } = this.#options(null, "", { stdin: `${message}\n` });
    const said = await must(
      ["git", "commit-tree", await this.#tree(tree), ...parents.flatMap((p) => ["-p", p])],
      {
        ...options,
        env: {
          ...env,
          ...Object.fromEntries(
            Object.entries(person).flatMap(([k, v]) => [
              [`GIT_AUTHOR_${k}`, v],
              [`GIT_COMMITTER_${k}`, v],
            ]),
          ),
        },
      },
    );
    return said.trim();
  }
  async #tree(name: string): Promise<string> {
    return (await this.#git(["rev-parse", "--verify", `${name}`])).trim();
  }
  /**
   * Ends every new commit with `trailers`, so each says for itself what it came from. The same
   * commit always becomes the same one. `known` ends the history that is not ours to touch, and
   * `done` remembers earlier rounds.
   */
  async stamp(
    head: string,
    known: string[],
    trailers: string[],
    done: Map<string, string>,
  ): Promise<string> {
    const list = await this.#git(
      ["rev-list", "--reverse", "--topo-order", head, "--not", ...known],
      { keepBytes: MAX_NAMES },
    );
    const fresh = list.split("\n").filter((sha) => sha && !done.has(sha));
    // One byte is one character: a message may be in any encoding.
    const lines = trailers.map((t) => Buffer.from(t).toString("latin1"));
    for (const sha of fresh) {
      const raw = await this.#git(["cat-file", "commit", sha], { encoding: "latin1" });
      const end = raw.indexOf("\n\n");
      const headers = raw
        .slice(0, end)
        // A signature is about the commit as it was.
        .replace(/\ngpgsig(?:-sha256)? .*(?:\n .*)*/g, "")
        .replace(/^parent (\S+)$/gm, (_, parent: string) => `parent ${done.get(parent) ?? parent}`);
      let message = raw.slice(end + 2);
      const missing = lines.filter((line) => !message.split("\n").includes(line));
      if (missing.length && !message.includes(UNCOMMITTED)) {
        message = message.trimEnd();
        const last = message.split("\n\n").slice(1).at(-1) ?? "";
        const joins = last && last.split("\n").every((line) => /^[\w-]+: /.test(line));
        message += `${joins ? "\n" : "\n\n"}${missing.join("\n")}\n`;
      }
      const stamped = await this.#git(["hash-object", "-t", "commit", "-w", "--stdin"], {
        stdin: Buffer.from(`${headers}\n\n${message}`, "latin1"),
      });
      done.set(sha, stamped.trim());
    }
    return done.get(head) ?? head;
  }
  async point(ref: string, sha: string): Promise<void> {
    await this.#git(["update-ref", ref, sha]);
  }

  /** Writes everything after `base` to a file that `receive` reads. */
  async save(ref: string, base: string, file: string): Promise<void> {
    await this.#git(["bundle", "create", "--quiet", file, ref, "--not", base]);
  }
  /**
   * Takes the one ref of such a file, which has to be `sha`. The base it builds on may be gone from
   * the branches since: then the commit itself is asked for.
   */
  async receive(
    host: Host,
    file: string,
    sha: string,
    to: string,
    signal: AbortSignal,
  ): Promise<void> {
    const named = await run(
      ["sed", "-n", "-e", "/^$/q", "-e", "s/^-\\([0-9a-f]*\\).*/\\1/p", file],
      { env: { ...plainEnvironment(), LC_ALL: "C" }, signal },
    );
    const lacks: { from: string; to: string }[] = [];
    for (const from of named.stdout.split("\n").filter((name) => SHA.test(name)))
      await this.resolve(from).catch(() => lacks.push({ from, to: `${to}/base-${lacks.length}` }));
    if (lacks.length) await this.fetch(host, lacks, sha, signal);
    await must(
      [
        "git",
        "-c",
        "fetch.fsckObjects=true",
        "fetch",
        "--quiet",
        "--force",
        "--no-tags",
        "--no-write-fetch-head",
        "--",
        file,
        `+refs/*:${to}/*`,
      ],
      this.#options(null, "file", { signal }),
    );
    await this.#git(["cat-file", "-e", `${sha}^{commit}`]);
    await this.forget(to);
    await this.point(to, sha);
  }

  /** The history and tags fetched for this attempt as one stream. */
  bundle(prefix: string, signal: AbortSignal): { stream: Readable; done: Promise<void> } {
    const options = this.#options(null, "", {});
    const child = spawn("git", ["bundle", "create", "--quiet", "-", `--glob=${prefix}/*`], {
      cwd: this.dir,
      env: options.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stop = () => killGroup(child);
    signal.addEventListener("abort", stop, { once: true });
    let said = "";
    child.stderr.on("data", (chunk: Buffer) => (said = (said + chunk.toString()).slice(-1000)));
    const done = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => {
        signal.removeEventListener("abort", stop);
        if (code === 0) resolve();
        else reject(new Error(`Cannot pack the repository: ${said.trim()}`));
      });
    });
    done.catch(() => {});
    return { stream: child.stdout, done };
  }

  /**
   * Moves one ref of the host from exactly `expected` (null: it must not exist) to `sha`. A push
   * whose answer was lost counts as done when the host shows its result. False: someone else moved it,
   * and it is as they left it. `hasty`: what a host does not take soon can go elsewhere.
   */
  async push(
    host: Host,
    sha: string,
    ref: string,
    expected: string | null,
    signal: AbortSignal,
    hasty = false,
  ): Promise<boolean> {
    if (!SHA.test(sha)) throw new Error("Not a commit.");
    const result = await this.#remote(
      [
        "push",
        "--quiet",
        "--no-verify",
        "--no-recurse-submodules",
        `--force-with-lease=${ref}:${expected ?? ""}`,
        "--",
        host.url,
        `${sha}:${ref}`,
      ],
      host,
      { signal },
      hasty ? 1 : PATIENCE,
    );
    if (result.code === 0) return true;
    signal.throwIfAborted();
    const now = (await this.look(host, [ref], signal)).refs.get(ref) ?? null;
    if (now === sha) return true;
    if (now !== expected) return false;
    throw new HostError("The code host did not take the push.", saying(result.stderr, 900));
  }

  async forget(prefix: string): Promise<void> {
    const refs = await this.#git(["for-each-ref", "--format=delete %(refname)", prefix]);
    if (refs) await this.#git(["update-ref", "--stdin"], { stdin: refs });
  }
  /** Removes files that stopped commands left half written. */
  async #clean() {
    const packs = join(this.dir, "objects/pack");
    for (const name of await readdir(packs).catch(() => []))
      if (name.startsWith("tmp_")) await rm(join(packs, name), { force: true });
    await rm(join(this.dir, INCOMING), { recursive: true, force: true });
  }
  /** What a killed supervisor left, the refs of its attempts too, but for those of `keep`. */
  async restore(keep: string[] = []): Promise<void> {
    await this.#clean();
    const refs = (await this.#git(["for-each-ref", "--format=%(refname)", "refs/shift"]))
      .split("\n")
      .filter((ref) => ref && !keep.includes(ref.split("/")[2]!));
    if (refs.length)
      await this.#git(["update-ref", "--stdin"], {
        stdin: refs.map((ref) => `delete ${ref}\n`).join(""),
      });
  }
  /** Whether these commits of an earlier run are still here. A copy that is gone is made again, empty. */
  async takeUp(commits: string[]): Promise<boolean> {
    if (!this.#sample) await this.#alone(() => this.#make(commits[0]!));
    for (const sha of commits) if (!(await this.resolve(sha).catch(() => null))) return false;
    return true;
  }
  /** Only while nobody uses the mirror. */
  async tidy(): Promise<void> {
    await this.#alone(async () => {
      await this.#clean();
      while (this.#retired)
        await rm(this.dir + ".old" + this.#retired--, { recursive: true, force: true });
    });
    await run(
      [
        "git",
        "-c",
        "gc.auto=2000",
        "-c",
        "gc.autoPackLimit=40",
        "-c",
        "gc.autoDetach=false",
        "gc",
        "--auto",
        "--quiet",
        "--prune=1.day.ago",
      ],
      this.#options(null, "", {}),
    );
  }
}

/** All mirrors of a node. */
export class Mirrors {
  readonly #dir: string;
  readonly #open = new Map<string, Mirror>();
  constructor(dir: string) {
    this.#dir = dir;
  }

  /** `key` names the repository: two attempts on it share one copy. */
  async use<T>(key: string, work: (mirror: Mirror) => Promise<T>): Promise<T> {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    const name = createHash("sha256").update(key).digest("hex").slice(0, 32);
    const mirror = this.#open.get(name) ?? new Mirror(join(this.#dir, `${name}.git`));
    this.#open.set(name, mirror);
    mirror.users++;
    try {
      return await work(mirror);
    } finally {
      if (mirror.users === 1) await mirror.tidy().catch(() => {});
      mirror.users--;
      if (!mirror.users) this.#open.delete(name);
    }
  }

  /** Clears what a killed supervisor left half done, but for the attempts of `keep`. Call before any mirror is used. */
  async sweep(keep: string[] = []): Promise<void> {
    for (const name of await readdir(this.#dir).catch(() => [])) {
      const dir = join(this.#dir, name);
      if (!name.endsWith(".git")) await rm(dir, { recursive: true, force: true });
      else
        for (const left of [
          "packed-refs.lock",
          "config.lock",
          "HEAD.lock",
          "shallow.lock",
          "gc.pid",
        ])
          await rm(join(dir, left), { force: true });
      // A copy too damaged for this is made again when it is used.
      if (name.endsWith(".git")) await new Mirror(dir).restore(keep).catch(() => {});
    }
  }

  /** Drops mirrors nobody uses, the longest unused first, until `enough` says stop. */
  async evict(enough: () => Promise<boolean>): Promise<void> {
    const found = [];
    for (const name of await readdir(this.#dir).catch(() => []))
      found.push({ name, used: (await stat(join(this.#dir, name))).mtimeMs });
    for (const { name } of found.toSorted((a, b) => a.used - b.used)) {
      if (await enough()) return;
      if (!this.#open.has(name.split(".")[0]!))
        await rm(join(this.#dir, name), { recursive: true, force: true });
    }
  }
}
