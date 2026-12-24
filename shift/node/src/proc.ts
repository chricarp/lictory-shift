import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { Transform, type Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { pipeline } from "node:stream/promises";

export type RunOptions = {
  cwd?: string | undefined;
  /** The whole environment of the command. Nothing is inherited. */
  env?: Record<string, string>;
  stdin?: string | Buffer | Readable | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  /** Sees output as it comes, both streams together. */
  onOutput?: ((text: string) => void) | undefined;
  /** Most of what is kept of each stream. The end is kept. */
  keepBytes?: number;
  /** `latin1` keeps every byte one character, for output that is no text. */
  encoding?: "utf8" | "latin1";
};
export type RunResult = { code: number; stdout: string; stderr: string };

export class RunError extends Error {
  readonly result: RunResult;
  constructor(message: string, result: RunResult) {
    super(message);
    this.result = result;
  }
}

/** It said nothing about why it had not ended in the time it had. */
export class TooSlow extends Error {}

/** Ends a process and everything in its group. */
export function killGroup(child: ChildProcess | number, signal: NodeJS.Signals = "SIGKILL"): void {
  const pid = typeof child === "number" ? child : child.pid;
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
}

const tail = (limit: number, encoding: BufferEncoding) => {
  const chunks: Buffer[] = [];
  let size = 0;
  return {
    push(chunk: Buffer) {
      chunks.push(chunk);
      size += chunk.length;
      while (size - chunks[0]!.length >= limit) size -= chunks.shift()!.length;
    },
    text: () => Buffer.concat(chunks).toString(encoding),
  };
};

/**
 * Runs a command in its own process group and never through a shell. A timeout or abort ends the
 * whole group. Rejects when it cannot start or was stopped; an exit code is the caller's to read.
 */
export async function run(argv: string[], options: RunOptions = {}): Promise<RunResult> {
  const { signal, timeoutMs, keepBytes = 1024 * 1024, encoding = "utf8" } = options;
  signal?.throwIfAborted();
  const [file, ...args] = argv;
  const child = spawn(file!, args, {
    cwd: options.cwd,
    env: options.env ?? {},
    detached: true,
    stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  const stdout = tail(keepBytes, encoding);
  const stderr = tail(Math.min(keepBytes, 256 * 1024), "utf8");
  const watch = (stream: Readable, into: typeof stdout) => {
    const decoder = new StringDecoder("utf8");
    stream.on("data", (chunk: Buffer) => {
      into.push(chunk);
      options.onOutput?.(decoder.write(chunk));
    });
  };
  watch(child.stdout!, stdout);
  watch(child.stderr!, stderr);

  let stopped: Error | null = null;
  const stop = (why: Error) => {
    stopped ??= why;
    killGroup(child);
    // A grandchild outside the group may hold the pipes open.
    child.stdout!.destroy();
    child.stderr!.destroy();
  };
  const timer =
    timeoutMs === undefined
      ? null
      : setTimeout(
          () => stop(new TooSlow(`${file} took longer than ${Math.round(timeoutMs / 1000)} s.`)),
          timeoutMs,
        );
  const onAbort = () =>
    stop(signal!.reason instanceof Error ? signal!.reason : new Error("Stopped."));
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const exit = new Promise<number>((resolve, reject) => {
      child.once("error", (error: NodeJS.ErrnoException) =>
        reject(error.code === "ENOENT" ? new Error(`${file} is not installed.`) : error),
      );
      child.once("close", (code) => resolve(code ?? 1));
    });
    let feeding: Promise<void> = Promise.resolve();
    if (options.stdin !== undefined) {
      if (typeof options.stdin === "string" || Buffer.isBuffer(options.stdin)) {
        child.stdin!.on("error", () => {});
        child.stdin!.end(options.stdin);
      } else
        feeding = pipeline(options.stdin, child.stdin!).catch((error: NodeJS.ErrnoException) => {
          // The command stopped reading: its exit code says why.
          if (error.code !== "EPIPE" && error.code !== "ERR_STREAM_PREMATURE_CLOSE") stop(error);
        });
    }
    const code = await exit;
    await feeding;
    if (stopped) throw stopped;
    return { code, stdout: stdout.text(), stderr: stderr.text() };
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/** Like `run`, but a non-zero exit is an error that says what the command said. */
export async function must(argv: string[], options: RunOptions = {}): Promise<string> {
  const result = await run(argv, options);
  if (result.code === 0) return result.stdout;
  const said = (result.stderr.trim() || result.stdout.trim()).slice(-1500);
  throw new RunError(said || `${argv[0]} ended with ${result.code}.`, result);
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

/** A port of this machine that was free a moment ago. */
export const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
