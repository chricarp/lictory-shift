import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { reason, warn } from "./log.ts";
import { INCOMING } from "./pointer.ts";
import { output } from "./proc.ts";
import type { Sandbox } from "./sandbox/sandbox.ts";

/** Where package managers keep what they downloaded, in the home folder. */
const FOLDERS = [
  ".cache/pip",
  ".cache/uv",
  ".cache/yarn",
  ".npm/_cacache",
  ".local/share/pnpm/store",
  ".bun/install/cache",
  ".yarn/berry/cache",
  ".cargo/registry",
  "go/pkg/mod/cache/download",
  ".m2/repository",
  ".gradle/caches",
];
const MAX_KB = 2 * 2 ** 20;

const UNPACK = `cd "$HOME"; tar -xf -`;
/** Prints a folder a line, or nothing when the setup command downloaded nothing new or far too much. */
const FRESH = `
began=$1 most=$2; shift 2; cd "$HOME"
for folder; do [ -d "$folder" ] && set -- "$@" "$folder"; shift; done
[ $# -gt 0 ] || exit 0
[ -n "$(find "$@" -type f -cnewer "$began" 2>/dev/null | head -n 1)" ] || exit 0
[ "$(du -sck "$@" | tail -n 1 | cut -f1)" -le "$most" ] || exit 0
printf '%s\\n' "$@"
`;

/**
 * What a project's setup command downloaded, for its next jobs. A folder that jobs write to would let
 * one agent leave something for the next, so this is taken after a setup on the base branch alone,
 * before any agent runs, and each job gets a copy. A failure here costs time and nothing else.
 */
export class Packages {
  readonly #sandbox: Sandbox;
  readonly #dir: string;
  readonly #signal: AbortSignal;
  /** `dir` belongs to one repository. */
  constructor(sandbox: Sandbox, dir: string, signal: AbortSignal) {
    this.#sandbox = sandbox;
    this.#dir = dir;
    this.#signal = signal;
  }
  get #file() {
    return join(this.#dir, "stores.tar");
  }
  get #began() {
    return `${this.#sandbox.paths.tmp}/setup-began`;
  }
  #sh(script: string, args: string[] = [], stdin?: ReturnType<typeof createReadStream>) {
    return this.#sandbox.run(["sh", "-eu", "-c", script, "sh", ...args], {
      signal: this.#signal,
      timeoutMs: 10 * 60_000,
      stdin,
    });
  }
  async #try(what: string, work: () => Promise<void>) {
    await work().catch((error) => {
      this.#signal.throwIfAborted();
      warn(what, { error: reason(error) });
    });
  }

  /** Before the setup command. */
  unpack(): Promise<void> {
    return this.#try("Could not reuse downloaded packages", async () => {
      if (await stat(this.#file).catch(() => null))
        await this.#sh(UNPACK, [], createReadStream(this.#file));
      await this.#sh('touch "$1"', [this.#began]);
    });
  }
  /** After it, and only when nothing of an agent was there. */
  keep(): Promise<void> {
    return this.#try("Could not keep downloaded packages", async () => {
      const { stdout } = await this.#sh(FRESH, [this.#began, String(MAX_KB), ...FOLDERS]);
      const folders = stdout.split("\n").filter(Boolean);
      if (!folders.length) return;
      const part = join(this.#dir, INCOMING, randomUUID());
      await mkdir(dirname(part), { recursive: true, mode: 0o700 });
      const { home } = this.#sandbox.paths;
      try {
        await pipeline(
          output(this.#sandbox.command(["tar", "-cf", "-", "-C", home, ...folders]), this.#signal),
          createWriteStream(part, { mode: 0o600 }),
        );
        await rename(part, this.#file);
      } finally {
        await rm(part, { force: true });
      }
    });
  }
}
