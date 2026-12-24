import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  statfs,
  type FileHandle,
} from "node:fs/promises";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { MachineReport } from "@lictory/shift-contracts/node-protocol";
import type { Begun } from "./attempt.ts";
import type { SandboxHost } from "./sandbox/sandbox.ts";

const identity = z.object({
  url: z.string(),
  nodeId: z.string(),
  credential: z.string(),
  /** What the last good start found here, to say while a start does not find it. */
  found: z.custom<Pick<MachineReport, "engineVersion" | "harnesses">>().optional(),
});
export type Identity = z.infer<typeof identity>;
const lease = z.object({
  attemptId: z.string(),
  leaseToken: z.string(),
  /** Since its agent began: what it takes to save its work after this node was killed. */
  begun: z.custom<Begun>().optional(),
});
export type LeaseRecord = z.infer<typeof lease>;

/** How long work waits here for a person when nobody else could take it. */
export const KEPT_DAYS = 14;
/** Drops what nobody came for and the parts a killed node left, and gives the rest. */
export async function expire(dir: string) {
  const left = [];
  for (const name of await readdir(dir).catch((): string[] => [])) {
    const path = join(dir, name);
    const found = await stat(path).catch(() => null);
    if (!found) continue;
    const days = name.endsWith(".part") ? 1 / 24 : KEPT_DAYS;
    if (Date.now() - found.mtimeMs > days * 86_400_000) await rm(path, { force: true });
    else left.push({ path, job: name.split(".")[0]!, size: found.size, at: found.mtimeMs });
  }
  return left;
}

/** Tells a process from a later one that got the same number. */
function startOf(pid: number): string | null {
  if (process.platform === "linux")
    try {
      // The 20th value after the name, which may itself hold spaces and brackets.
      return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)!.split(" ")[19]!;
    } catch {
      return null;
    }
  try {
    return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C" },
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

/** Takes the kernel's lock on an open folder. Two starts that both find a dead node's file cannot both have it. */
function lockable(fd: number, dir: string): boolean {
  if (process.platform !== "linux") return true;
  const { status } = spawnSync("flock", ["-n", "3"], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    stdio: ["ignore", "ignore", "ignore", fd],
  });
  if (status === null || status > 1)
    throw new Error(`Cannot lock ${dir}. The node needs flock, from util-linux.`);
  return status === 0;
}

/** The node's own folder. Only its user can read it. */
export class State {
  readonly dir: string;
  readonly attempts: string;
  readonly mirrors: string;
  /** Work that only this machine has. */
  readonly kept: string;
  /** The plans somebody signed in to on this machine. */
  readonly signIns: string;
  readonly #leases: string;
  readonly #identity: string;
  readonly #lock: string;
  /** Open as long as the node runs: the kernel's lock hangs on it and ends with it, however it ends. */
  #folder: FileHandle | null = null;
  constructor(dir: string) {
    this.dir = dir;
    this.attempts = join(dir, "attempts");
    this.mirrors = join(dir, "mirrors");
    this.kept = join(dir, "kept");
    this.signIns = join(dir, "sign-ins");
    this.#leases = join(dir, "leases");
    this.#identity = join(dir, "node.json");
    this.#lock = join(dir, "node.pid");
  }

  async #write(path: string, text: string) {
    const next = `${path}.${process.pid}`;
    const file = await open(next, "w", 0o600);
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(next, path);
  }

  /** Makes this process the only node on the folder. */
  async open(): Promise<void> {
    for (const dir of [this.dir, this.attempts, this.mirrors, this.#leases])
      await mkdir(dir, { recursive: true, mode: 0o700 });
    const folder = await open(this.dir, "r");
    try {
      const other = await readFile(this.#lock, "utf8")
        .then(JSON.parse)
        .catch(() => null);
      const alive = other?.pid && startOf(other.pid);
      if (!lockable(folder.fd, this.dir) || (alive && alive === other.start))
        throw new Error(
          `A node already runs on ${this.dir}${other?.pid ? ` (process ${other.pid})` : ""}. Stop it, or set SHIFT_NODE_DIR.`,
        );
      // On a full disk the first file could not be written.
      await expire(this.kept);
      await this.#write(
        this.#lock,
        JSON.stringify({ pid: process.pid, start: startOf(process.pid) }),
      );
      this.#folder = folder;
    } catch (error) {
      await folder.close();
      throw error;
    }
  }
  async close(): Promise<void> {
    if (!this.#folder) return;
    await rm(this.#lock, { force: true });
    await this.#folder.close();
    this.#folder = null;
  }

  async identity(): Promise<Identity | null> {
    const text = await readFile(this.#identity, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (text === null) return null;
    const parsed = identity.safeParse(JSON.parse(text));
    if (!parsed.success)
      throw new Error(`${this.#identity} is damaged. Remove it and enroll again.`);
    return parsed.data;
  }
  saveIdentity(value: Identity): Promise<void> {
    return this.#write(this.#identity, JSON.stringify(value));
  }

  /** Written before an attempt starts, so a node that was killed can give the job back at once. */
  saveLease(value: LeaseRecord): Promise<void> {
    return this.#write(join(this.#leases, `${value.attemptId}.json`), JSON.stringify(value));
  }
  dropLease(attemptId: string): Promise<void> {
    return rm(join(this.#leases, `${attemptId}.json`), { force: true });
  }
  async leases(): Promise<LeaseRecord[]> {
    const found: LeaseRecord[] = [];
    for (const name of await readdir(this.#leases)) {
      const text = await readFile(join(this.#leases, name), "utf8").catch(() => "");
      try {
        found.push(lease.parse(JSON.parse(text)));
      } catch {
        await rm(join(this.#leases, name), { force: true });
      }
    }
    return found;
  }

  #volumeMb: number | null = null;
  #sampleAfter = 0;
  /** Why nobody knows what is free where the jobs are. That is not the same as nothing. */
  unmeasured: string | null = null;
  /** Looks into a throwaway volume, never at the job's own tools or output. */
  async measure(host: Pick<SandboxHost, "probe">): Promise<void> {
    this.#sampleAfter = Infinity;
    const { code, stdout, stderr } = await host
      .probe(["df", "-Pk", "/shift"])
      .catch((error: Error) => ({ code: 1, stdout: "", stderr: error.message }));
    const kb = code === 0 ? Number(stdout.trim().split("\n").at(-1)?.split(/\s+/)[3]) : NaN;
    const known = Number.isFinite(kb) && kb >= 0;
    this.#volumeMb = known ? Math.floor(kb / 1024) : null;
    this.unmeasured = known ? null : (stderr || stdout).trim().slice(0, 300) || "df says nothing.";
    this.#sampleAfter = performance.now() + (known ? 30_000 : 5000);
  }
  /** The least that is known to be free. The volume is measured beside the heartbeat, not in its way. */
  async freeDiskMb(host?: Pick<SandboxHost, "isolation" | "probe">): Promise<number> {
    if (host?.isolation === "container" && performance.now() >= this.#sampleAfter) {
      const first = this.#sampleAfter === 0;
      const sample = this.measure(host);
      if (first) await sample;
    }
    const { bavail, bsize } = await statfs(this.dir);
    const local = Math.floor((bavail * bsize) / 2 ** 20);
    return host ? Math.min(local, this.volumeMb) : local;
  }
  get volumeMb() {
    return this.#volumeMb ?? Infinity;
  }
}
