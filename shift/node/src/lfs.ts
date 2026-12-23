import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { lookup } from "node:dns/promises";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat, statfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable, Transform, type TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isMetadata, reach } from "@lictory/shift-contracts/addresses";
import { z } from "zod";
import { authorization, type GitCredential } from "./git.ts";
import { INCOMING, OBJECTS, type Pointer } from "./pointer.ts";
import { killGroup } from "./proc.ts";

export const objectPath = (oid: string) => `${oid.slice(0, 2)}/${oid.slice(2, 4)}/${oid}`;

const TYPE = "application/vnd.git-lfs+json";
const action = z.object({
  href: z.url({ protocol: /^https?$/ }),
  header: z.record(z.string(), z.string()).default({}),
});
type Action = z.infer<typeof action>;
const answer = z.object({
  objects: z.array(
    z.object({
      oid: z.string(),
      size: z.number(),
      actions: z
        .object({ download: action, upload: action, verify: action })
        .partial()
        .nullish()
        .transform((v) => v ?? {}),
      error: z.object({ code: z.number(), message: z.string() }).nullish(),
    }),
  ),
});
type Asked = z.infer<typeof answer>["objects"][number];

/** The host has no Git LFS for this repository, or not for us. */
export class NoLfs extends Error {}

/** Lets exactly the promised content through and holds its end back until the hash is right. */
export class Verified extends Transform {
  readonly #hash = createHash("sha256");
  readonly #want: Pointer;
  #size = 0;
  #last: Buffer | null = null;
  constructor(want: Pointer) {
    super();
    this.#want = want;
  }
  override _transform(chunk: Buffer, _: BufferEncoding, done: TransformCallback): void {
    this.#hash.update(chunk);
    this.#size += chunk.length;
    if (this.#size > this.#want.size) return done(new Error("A Git LFS file has the wrong size."));
    const ready = this.#last;
    this.#last = chunk;
    done(null, ready ?? undefined);
  }
  override _flush(done: TransformCallback): void {
    if (this.#size !== this.#want.size || this.#hash.digest("hex") !== this.#want.oid)
      return done(new Error("A Git LFS file is not what its pointer says."));
    done(null, this.#last ?? undefined);
  }
}

/** The repository's large files on its host. Only the supervisor talks to it, like for git itself. */
export class LfsHost {
  readonly #url: string;
  readonly #credential: () => Promise<GitCredential>;
  readonly #signal: AbortSignal;
  #known: { value: GitCredential; at: number } | null = null;

  constructor(url: string, credential: () => Promise<GitCredential>, signal: AbortSignal) {
    this.#url = url.replace(/\/+$/, "");
    this.#credential = credential;
    this.#signal = signal;
  }
  /** Credentials live for minutes, large downloads may take longer. */
  async #auth(): Promise<Record<string, string>> {
    if (!this.#known || performance.now() - this.#known.at > 120_000)
      this.#known = { value: await this.#credential(), at: performance.now() };
    const { value } = this.#known;
    return value ? { authorization: authorization(value) } : {};
  }
  /** What the host says for its storage, and our credential only for the host itself. */
  async #headers({ href, header }: Action): Promise<Record<string, string>> {
    const own = new URL(href).origin === new URL(this.#url).origin;
    const signed = Object.keys(header).some((name) => name.toLowerCase() === "authorization");
    return own && !signed ? { ...(await this.#auth()), ...header } : header;
  }

  /** The host names its storage, but not what only this machine reaches: its cloud's metadata, its own services. */
  async #storage(href: string): Promise<string> {
    const [to, host] = [href, this.#url].map((url) =>
      new URL(url).hostname.replace(/^\[|\]$/g, ""),
    ) as [string, string];
    // A repository on this machine may have its storage here, too.
    const here = to === host || host === "localhost" || reach(host) === "loopback";
    const found = await lookup(to, { all: true }).catch(() => []);
    for (const kind of isMetadata(to) ? ["never"] : found.map(({ address }) => reach(address)))
      if (kind === "never" || (kind === "loopback" && !here))
        throw new Error(`The host keeps its large files at ${to}, where Shift never goes.`);
    return href;
  }

  async ask(operation: "download" | "upload", objects: Pointer[]): Promise<Asked[]> {
    // The hub's own address takes the first, most hosts want the second.
    const bases = this.#url.endsWith(".git") ? [this.#url] : [this.#url, `${this.#url}.git`];
    let status = 0;
    for (const base of bases) {
      const res = await fetch(`${base}/info/lfs/objects/batch`, {
        method: "POST",
        headers: { accept: TYPE, "content-type": TYPE, ...(await this.#auth()) },
        body: JSON.stringify({ operation, transfers: ["basic"], hash_algo: "sha256", objects }),
        redirect: "manual",
        signal: AbortSignal.any([this.#signal, AbortSignal.timeout(60_000)]),
      });
      if (res.ok) {
        const wanted = new Map(objects.map((o) => [o.oid, o.size]));
        const received = answer
          .parse(await res.json())
          .objects.filter(({ oid, size }) => wanted.get(oid) === size && wanted.delete(oid));
        if (wanted.size) throw new Error("The Git LFS host omitted requested objects.");
        return received;
      }
      await res.body?.cancel();
      status = res.status;
      if (status >= 500 && status !== 501)
        throw new Error(`The host's Git LFS answered ${status}.`);
    }
    throw new NoLfs(`The host offers no Git LFS for this repository (${status}).`);
  }

  async download(object: Pointer, from: Action, to: string, part: string): Promise<void> {
    const headers = new Headers(await this.#headers(from));
    const signal = AbortSignal.any([this.#signal, AbortSignal.timeout(60 * 60_000)]);
    const ask = async (href: string) =>
      fetch(await this.#storage(href), { headers, signal, redirect: "manual" });
    let { href } = from;
    let res = await ask(href);
    for (let hops = 0; hops < 5 && res.status >= 300 && res.status < 400; hops++) {
      await res.body?.cancel();
      const next = new URL(res.headers.get("location") ?? "", href);
      if (next.origin !== new URL(href).origin) headers.delete("authorization");
      res = await ask((href = next.href));
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Error(`The host's storage answered ${res.status}.`);
    }
    for (const path of [to, part]) await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    try {
      await pipeline(
        Readable.fromWeb(res.body as import("node:stream/web").ReadableStream),
        new Verified(object),
        createWriteStream(part, { mode: 0o600 }),
      );
      await rename(part, to);
    } finally {
      await rm(part, { force: true });
    }
  }

  async upload(object: Pointer, actions: Asked["actions"], content: Readable): Promise<void> {
    const to = actions.upload!;
    const body = new Verified(object);
    const feeding = pipeline(content, body);
    feeding.catch(() => {});
    const res = await fetch(await this.#storage(to.href), {
      method: "PUT",
      headers: {
        "content-type": "application/octet-stream",
        ...(await this.#headers(to)),
        // Storage wants to know before it takes anything.
        "content-length": String(object.size),
      },
      body: Readable.toWeb(body) as ReadableStream,
      duplex: "half",
      redirect: "error",
      signal: AbortSignal.any([this.#signal, AbortSignal.timeout(60 * 60_000)]),
    } as RequestInit).catch(async (error) => {
      // Why the content ended early says more than that the request failed.
      content.destroy();
      await feeding;
      throw error;
    });
    await res.body?.cancel();
    if (!res.ok) throw new Error(`The host's storage answered ${res.status}.`);
    if (!actions.verify) return;
    const checked = await fetch(await this.#storage(actions.verify.href), {
      method: "POST",
      headers: { accept: TYPE, "content-type": TYPE, ...(await this.#headers(actions.verify)) },
      body: JSON.stringify(object),
      redirect: "error",
      signal: AbortSignal.any([this.#signal, AbortSignal.timeout(60_000)]),
    });
    await checked.body?.cancel();
    if (!checked.ok)
      throw new Error(`The host did not confirm a Git LFS file (${checked.status}).`);
  }
}

async function each<T>(items: T[], atOnce: number, work: (item: T) => Promise<void>) {
  const left = items.values();
  await Promise.all(
    Array.from({ length: atOnce }, async () => {
      for (const item of left) await work(item);
    }),
  );
}
const batches = <T>(items: T[]): T[][] =>
  Array.from({ length: Math.ceil(items.length / 100) }, (_, i) =>
    items.slice(i * 100, i * 100 + 100),
  );
const megabytes = (objects: Pointer[]) =>
  Math.ceil(objects.reduce((sum, { size }) => sum + size, 0) / 1e6);

/** Brings objects into `mirror`, where later attempts use them again. Returns what is there and why the rest is not. */
export async function fetchObjects(
  host: LfsHost,
  wanted: Pointer[],
  mirror: string,
): Promise<{ there: Pointer[]; problem: string | null }> {
  const folder = join(mirror, OBJECTS);
  const there: Pointer[] = [];
  const missing: Pointer[] = [];
  for (const object of wanted) {
    const found = await stat(join(folder, objectPath(object.oid))).catch(() => null);
    (found?.size === object.size ? there : missing).push(object);
  }
  if (!missing.length) return { there, problem: null };
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const { bavail, bsize } = await statfs(folder);
  // Once here and once in the sandbox, and something has to be left for the work.
  if (megabytes(missing) * 2 + 2000 > (bavail * bsize) / 1e6)
    return { there, problem: `${megabytes(missing)} MB do not fit on this node's disk.` };
  let problem: string | null = null;
  for (const some of batches(missing)) {
    const asked = new Map((await host.ask("download", some)).map((o) => [o.oid, o]));
    await each(some, 4, async (object) => {
      const { actions, error } = asked.get(object.oid) ?? {};
      if (!actions?.download) {
        problem = error?.message ?? "The host does not have all of them.";
        return;
      }
      try {
        await host.download(
          object,
          actions.download,
          join(folder, objectPath(object.oid)),
          join(mirror, INCOMING, randomUUID()),
        );
        there.push(object);
      } catch (error) {
        // One bad file is no reason to go without the others.
        problem = (error as Error).message;
      }
    });
  }
  return { there, problem };
}

/** Sends the host what it does not have yet. `open` reads an object, or gives null when it is not there. */
export async function sendObjects(
  host: LfsHost,
  objects: Pointer[],
  open: (object: Pointer) => Promise<Readable | null>,
): Promise<{ missing: Pointer[] }> {
  const missing: Pointer[] = [];
  for (const some of batches(objects))
    await each(await host.ask("upload", some), 4, async ({ oid, size, actions, error }) => {
      if (error) throw new Error(`The host refused a Git LFS file: ${error.message}`);
      if (!actions.upload) return;
      const content = await open({ oid, size });
      if (!content) return void missing.push({ oid, size });
      await host.upload({ oid, size }, actions, content);
    });
  return { missing };
}

/** The objects as one stream for `tar -x` on the other side. */
export function pack(folder: string, objects: Pointer[], signal: AbortSignal): Readable {
  return output(
    ["tar", "-cf", "-", "-C", folder, "-T", "-"],
    signal,
    {
      PATH: process.env.PATH!,
    },
    objects.map(({ oid }) => objectPath(oid)).join("\n"),
  );
}
/** What a command prints, as it comes. It ends with an error when the command does. */
export function output(
  argv: string[],
  signal: AbortSignal,
  env: Record<string, string> = {},
  stdin = "",
): Readable {
  const child = spawn(argv[0]!, argv.slice(1), {
    env,
    detached: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  child.stdin.on("error", () => {});
  child.stdin.end(stdin);
  const stop = () => {
    if (child.exitCode === null && child.signalCode === null) killGroup(child);
  };
  signal.addEventListener("abort", stop, { once: true });
  const through = new Transform({
    transform: (chunk, _, done) => done(null, chunk),
  });
  child.once("error", (error) => through.destroy(error));
  child.stdout.on("error", (error) => through.destroy(error));
  child.stdout.pipe(through, { end: false });
  child.once("close", (code) => {
    signal.removeEventListener("abort", stop);
    if (code === 0) through.end();
    else through.destroy(new Error(`${argv[0]} ended with ${code}.`));
  });
  through.once("close", stop);
  return through;
}
