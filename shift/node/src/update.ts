import { createHash } from "node:crypto";
import {
  cp,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { bundlePath, release as shape } from "@lictory/shift-contracts/releases";
import type { Config } from "./config.ts";
import { plainEnvironment } from "./environment.ts";
import { info } from "./log.ts";
import { must } from "./proc.ts";
import { release } from "./release.ts";
import type { SandboxHost } from "./sandbox/sandbox.ts";

const MAX_BYTES = 64 * 2 ** 20;
/** How long a new version has to reach the hub before it counts as one that does not work. */
const UP_MS = 5 * 60_000;

/**
 * The folder the installer made: `versions/<version>`, the links `current` and `previous`, and small
 * files that `deploy/node/launch.sh` reads. `pending`: on trial. `failed`: taken back.
 */
export class Installation {
  readonly #dir: string;
  readonly #hub: string;
  readonly #image: string;
  readonly #enabled: boolean;
  /** A version that did not come up here. */
  failed: string | null = null;
  /** This version has yet to prove itself: where it cannot start, the one before comes back. */
  onTrial = false;
  /** After a failure on the way, so a broken download is not repeated at every heartbeat. */
  #notBefore = 0;
  constructor(dir: string, config: Config) {
    this.#dir = dir;
    this.#hub = config.SHIFT_URL.replace(/\/+$/, "");
    this.#image = config.SHIFT_NODE_IMAGE;
    this.#enabled = config.SHIFT_NODE_UPDATES;
  }
  #read(name: string) {
    return readFile(join(this.#dir, name), "utf8").then(
      (text) => text.trim(),
      () => null,
    );
  }
  async #link(name: string, target: string) {
    const next = join(this.#dir, "next");
    await rm(next, { force: true });
    await symlink(target, next);
    await rename(next, join(this.#dir, name));
  }

  async open(): Promise<void> {
    await rm(join(this.#dir, "ready"), { force: true });
    this.failed = await this.#read("failed");
    this.onTrial = (await this.#read("pending")) === release.version;
    if (!this.onTrial) return;
    setTimeout(() => {
      // Only a hub that answers can say that this version does not work with it.
      fetch(`${this.#hub}/healthz`, { signal: AbortSignal.timeout(10_000) }).then(
        async (res) => {
          if (res.ok && (await this.#read("pending"))) process.exit(1);
        },
        () => {},
      );
    }, UP_MS).unref();
  }
  /** The hub took this version's heartbeat: it stays. What only older versions needed goes. */
  async works(host: SandboxHost): Promise<void> {
    if ((await this.#read("pending")) === release.version) {
      this.failed = null;
      await rm(join(this.#dir, "failed"), { force: true });
    }
    for (const name of ["pending", "tries"]) await rm(join(this.#dir, name), { force: true });
    await writeFile(join(this.#dir, "ready"), release.version);
    const kept = new Set<string>();
    for (const name of ["current", "previous"])
      kept.add(await readlink(join(this.#dir, name)).catch(() => ""));
    const imageOf = async (version: string) =>
      this.#read(`${version}/release.json`)
        .then((text) => shape.parse(JSON.parse(text!)).image)
        .catch(() => null);
    const images = new Set([this.#image, ...(await Promise.all([...kept].map(imageOf)))]);
    for (const name of await readdir(join(this.#dir, "versions"))) {
      const old = `versions/${name}`;
      if (kept.has(old)) continue;
      const image = await imageOf(old);
      if (image && !images.has(image)) await host.discard?.(image).catch(() => {});
      await rm(join(this.#dir, old), { recursive: true, force: true });
    }
  }
  get takesUpdates(): boolean {
    return this.#enabled && Date.now() >= this.#notBefore;
  }

  /** Gets a version ready beside the running one, and tries whether it starts at all. */
  async fetch(offer: { version: string; sha256: string }, host: SandboxHost): Promise<void> {
    this.#notBefore = Date.now() + 10 * 60_000;
    const next = join(this.#dir, "versions", `${offer.version}.new`);
    // The version becomes a folder's name.
    const { version } = shape.pick({ version: true }).parse(offer);
    const res = await fetch(this.#hub + bundlePath(version), {
      redirect: "error",
      signal: AbortSignal.timeout(5 * 60_000),
    });
    if (!res.ok) throw new Error(`The hub has no node ${version} (${res.status}).`);
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const part of res.body!) {
      size += part.length;
      if (size > MAX_BYTES) throw new Error("The download is too large.");
      parts.push(part);
    }
    const bundle = Buffer.concat(parts);
    if (createHash("sha256").update(bundle).digest("hex") !== offer.sha256)
      throw new Error("The download is damaged.");
    await rm(next, { recursive: true, force: true });
    try {
      const runtime = join(next, "runtime");
      await mkdir(runtime, { recursive: true });
      const env = plainEnvironment();
      await must(["tar", "-xzf", "-", "-C", next], { stdin: bundle, env, timeoutMs: 60_000 });
      const { image } = shape.parse(JSON.parse(await readFile(join(next, "release.json"), "utf8")));
      if (host.fetch)
        // An image of the operator's own stays.
        await host.fetch(this.#image === release.image ? image : this.#image, runtime);
      else
        await cp(join(this.#dir, "current/runtime"), runtime, {
          recursive: true,
          verbatimSymlinks: true,
        });
      await must([join(runtime, "node"), join(next, "node/src/main.ts"), "--version"], {
        env: {
          ...env,
          LD_LIBRARY_PATH: [runtime, env.LD_LIBRARY_PATH].filter(Boolean).join(":"),
        },
        timeoutMs: 60_000,
      });
      const ready = join(this.#dir, "versions", version);
      await rm(ready, { recursive: true, force: true });
      await rename(next, ready);
    } catch (error) {
      await rm(next, { recursive: true, force: true });
      throw error;
    }
  }

  /** The next start is the new version. Called when nothing runs here any more. */
  async switch(version: string): Promise<void> {
    await rm(join(this.#dir, "tries"), { force: true });
    await this.#link("previous", await readlink(join(this.#dir, "current")));
    // Marked before it is chosen, so there is no moment in which nobody would take it back.
    await writeFile(join(this.#dir, "pending"), version);
    await this.#link("current", `versions/${version}`);
    info("Changing version", { from: release.version, to: version });
  }
}
