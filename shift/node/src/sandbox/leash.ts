import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import type { Duplex } from "node:stream";
import { killGroup } from "../proc.ts";
import { Mux } from "./mux.ts";

const read = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");
const source = `${read("./mux.ts")}\n${read("./inside.ts").replace(/^import .* from "\.\/mux\.ts";$/m, "")}`;
/** Passed as an argument, so the image and the node never disagree about its version. */
export const leashCommand = (node: string) => [
  node,
  "--input-type=module-typescript",
  "-e",
  source,
];

/** A runtime that hangs would otherwise hold its slot for ever. */
const READY_MS = 180_000;
/** Long: whoever goes on before the answer has what they start next ended too, such as saving the work. */
const STOP_MS = 60_000;
export class SandboxTimeout extends Error {}

export type Exit = { code: number | null; signal: string | null; error?: string };

/** The supervisor's end of the leash. */
export class Leash {
  readonly child: ChildProcess;
  /** The end of the engine's output, for an error a person can act on. */
  #output = "";
  #stopped: ((ended: number) => void) | null = null;
  readonly #ready = Promise.withResolvers<void>();
  readonly #mux: Mux;
  /** Settles once: the engine ended by itself, or the sandbox did. */
  readonly #ended = Promise.withResolvers<Exit>();

  constructor(
    argv: string[],
    env: Record<string, string>,
    /** Someone in the sandbox wants out. */
    onConnection?: (stream: Duplex) => void,
  ) {
    const child = spawn(argv[0]!, argv.slice(1), {
      env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    const late = setTimeout(() => {
      this.#ready.reject(
        new SandboxTimeout(`The sandbox was not ready after ${READY_MS / 60_000} minutes.`),
      );
      killGroup(child);
      child.stdout!.destroy();
      child.stderr!.destroy();
    }, READY_MS);
    this.#ready.promise.catch(() => {}).finally(() => clearTimeout(late));
    child.stdin!.on("error", () => {});
    child.stderr!.on("data", (chunk: Buffer) => {
      this.#output = (this.#output + chunk.toString("utf8")).slice(-8000);
    });
    this.#mux = new Mux(child.stdout!, child.stdin!, "supervisor");
    this.#mux.onControl = (said: { ready?: true; stopped?: number; exit?: Exit }) => {
      if (said.ready) this.#ready.resolve();
      if (said.stopped !== undefined) this.#stopped?.(said.stopped);
      if (said.exit) this.#ended.resolve(said.exit);
    };
    // Whoever speaks for the sandbox now is not our program any more.
    this.#mux.onBroken = () => killGroup(child);
    this.#mux.onStream = (_, stream) => (onConnection ? onConnection(stream) : stream.destroy());
    const gone = (exit: Exit) => {
      this.#ready.reject(
        new Error(exit.error ?? (this.output.trim() || "The sandbox did not start.")),
      );
      this.#stopped?.(0);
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

  /** A connection to a port in the sandbox. */
  connect(port: number): Duplex {
    return this.#mux.open(String(port));
  }

  start(argv: string[], env: Record<string, string>, cwd: string): void {
    this.#mux.control({ start: { argv, env, cwd } });
  }

  /**
   * Ends all that runs in the sandbox, and tells how much that was. The sandbox stays, to take the
   * work out of it.
   */
  async stop(): Promise<number> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return 0;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("The sandbox does not end what runs in it.")),
        STOP_MS,
      );
      this.#stopped = (ended) => {
        clearTimeout(timer);
        resolve(ended);
      };
      this.#mux.control({ stop: true });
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
