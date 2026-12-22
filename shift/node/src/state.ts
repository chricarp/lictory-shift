import { mkdir, open, readdir, readFile, rename, rm, statfs } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const identity = z.object({ url: z.string(), nodeId: z.string(), credential: z.string() });
export type Identity = z.infer<typeof identity>;
const lease = z.object({ attemptId: z.string(), leaseToken: z.string() });
export type LeaseRecord = z.infer<typeof lease>;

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

/** The node's own folder. Only its user can read it. */
export class State {
  readonly dir: string;
  readonly attempts: string;
  readonly mirrors: string;
  readonly #leases: string;
  readonly #identity: string;
  readonly #lock: string;
  constructor(dir: string) {
    this.dir = dir;
    this.attempts = join(dir, "attempts");
    this.mirrors = join(dir, "mirrors");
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
    const text = JSON.stringify({ pid: process.pid, start: startOf(process.pid) });
    for (let tries = 0; tries < 2; tries++) {
      try {
        const file = await open(this.#lock, "wx", 0o600);
        await file.writeFile(text);
        await file.close();
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const other = await readFile(this.#lock, "utf8").then(JSON.parse, () => null);
      const alive = other?.pid && other.pid !== process.pid && startOf(other.pid);
      if (alive && alive === other.start)
        throw new Error(
          `A node already runs on ${this.dir} (process ${other.pid}). Stop it, or set SHIFT_NODE_DIR.`,
        );
      await rm(this.#lock, { force: true });
    }
    throw new Error(`Cannot lock ${this.dir}.`);
  }
  async close(): Promise<void> {
    await rm(this.#lock, { force: true });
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

  async freeDiskMb(): Promise<number> {
    const { bavail, bsize } = await statfs(this.dir);
    return Math.floor((bavail * bsize) / 2 ** 20);
  }
}
