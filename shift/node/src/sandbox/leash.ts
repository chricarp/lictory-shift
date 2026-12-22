import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { killGroup } from "../proc.ts";

const source = readFileSync(new URL("./leash.mjs", import.meta.url), "utf8");
/** Passed as an argument, so the image and the node never disagree about its version. */
export const leashCommand = (node: string) => [node, "--input-type=module", "-e", source];

export type Exit = { code: number | null; signal: string | null; error?: string };

/** The supervisor's end of the leash. */
export class Leash {
  readonly child: ChildProcess;
  /** The end of the engine's output, for an error a person can act on. */
  #output = "";
  #stopped: (() => void) | null = null;
  readonly #ready = Promise.withResolvers<void>();
  /** Settles once: the engine ended by itself, or the sandbox did. */
  readonly #ended = Promise.withResolvers<Exit>();

  constructor(argv: string[], env: Record<string, string>) {
    const child = spawn(argv[0]!, argv.slice(1), {
      env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.#ready.promise.catch(() => {});
    child.stdin!.on("error", () => {});
    child.stderr!.on("data", (chunk: Buffer) => {
      this.#output = (this.#output + chunk.toString("utf8")).slice(-8000);
    });
    createInterface({ input: child.stdout! }).on("line", (line) => {
      let said: { ready?: true; stopped?: true; exit?: Exit };
      try {
        said = JSON.parse(line);
      } catch {
        return;
      }
      if (said.ready) this.#ready.resolve();
      if (said.stopped) this.#stopped?.();
      if (said.exit) this.#ended.resolve(said.exit);
    });
    const gone = (exit: Exit) => {
      this.#ready.reject(
        new Error(exit.error ?? (this.output.trim() || "The sandbox did not start.")),
      );
      this.#stopped?.();
      this.#ended.resolve(exit);
    };
    child.once("error", (error) => gone({ code: null, signal: null, error: error.message }));
    child.once("close", (code, signal) => gone({ code, signal }));
  }

  get output(): string {
    return this.#output;
  }
  get ready(): Promise<void> {
    return this.#ready.promise;
  }
  get ended(): Promise<Exit> {
    return this.#ended.promise;
  }

  start(argv: string[], env: Record<string, string>, cwd: string): void {
    this.child.stdin!.write(`${JSON.stringify({ start: { argv, env, cwd } })}\n`);
  }

  /** Ends the engine and all it started. The sandbox stays, to take the work out of it. */
  async stop(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 10_000);
      this.#stopped = () => {
        clearTimeout(timer);
        resolve();
      };
      this.child.stdin!.write(`${JSON.stringify({ stop: true })}\n`);
    });
  }

  /** Lets go: the leash ends everything, itself included. */
  async drop(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const closed = new Promise<void>((resolve) => void this.child.once("close", () => resolve()));
    this.child.stdin!.end();
    const timer = setTimeout(() => killGroup(this.child), 10_000);
    await closed;
    clearTimeout(timer);
  }
}
