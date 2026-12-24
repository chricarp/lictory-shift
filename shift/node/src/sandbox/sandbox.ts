import type { Isolation } from "@lictory/shift-contracts/node-protocol";
import type { Egress } from "../egress.ts";
import type { RunOptions, RunResult } from "../proc.ts";
import type { AgentId, AgentStore } from "./agent-volumes.ts";
import type { Exit } from "./leash.ts";

/** Folders of one attempt, as the agent sees them. */
export type Paths = {
  root: string;
  home: string;
  /** The engine's own data. */
  data: string;
  workspace: string;
  tmp: string;
};
export const pathsIn = (root: string): Paths => ({
  root,
  home: `${root}/home`,
  data: `${root}/engine`,
  workspace: `${root}/workspace`,
  tmp: `${root}/tmp`,
});

/** Where one attempt runs. Whatever runs in it is not trusted, git included. */
export type Sandbox = {
  readonly isolation: Isolation;
  readonly paths: Paths;
  /** How to start the engine in here. */
  readonly engine: string[];
  /** Settles when the engine, or the whole sandbox, ends. */
  readonly ended: Promise<Exit>;
  /** The end of the engine's output. */
  output(): string;
  run(argv: string[], options?: RunOptions): Promise<RunResult>;
  /** The host command that runs `argv` in here with its streams connected. Holds no secret. */
  command(argv: string[]): string[];
  /** Starts the engine and returns where the supervisor reaches it. The environment is in no argument list. */
  start(
    args: (port: number, host: string) => string[],
    env: Record<string, string>,
    /** A module in here that Node loads before the engine. */
    preload?: string,
  ): Promise<string>;
  /** An address of the hub, as this sandbox reaches it. */
  hubUrl(url: string): string;
  /** Holds everything in here still, or lets it go on where it was. */
  freeze(still: boolean): Promise<void>;
  /** Whether the system ended something in here because its memory was used up. */
  starved(): Promise<boolean>;
  /** Ends everything that runs in here, and tells how much that was. Files stay and `run` works. */
  stop(): Promise<number>;
  /** Reopen a dead sandbox for the last checkpoint only. */
  recover?(): Promise<void>;
  /** Ends everything and removes the files. `leave`: they stay for `reopen`. */
  destroy(leave?: boolean): Promise<void>;
};
/** Nothing of the sandbox is left. */
export class SandboxGone extends Error {}

/** Something that answers on a port beside the job. */
export type Service = {
  label: string;
  image: string;
  port: number;
  environment: Record<string, string>;
  /** Whom it runs as in the image Shift chose. Null: the project named the image, which knows best. */
  user: string | null;
};
/** What a project wants of a sandbox. */
export type Needs = {
  /** An image of its own. `optional`: Shift's will do when this one does not work. */
  image: { name: string; optional: boolean } | null;
  services: Service[];
  /** Tells people what they should know. */
  say(message: string): void;
};

export type SandboxHost = {
  readonly isolation: Isolation;
  /** Fails with what to do when sandboxes cannot be made here. */
  check(): Promise<void>;
  /** `egress`: the only way out, where the sandbox can hold its agent to it. */
  open(
    attemptId: string,
    egress?: Egress | null,
    needs?: Needs | null,
    /** Which of its versions the job finds in there. */
    agents?: readonly AgentId[],
  ): Promise<Sandbox>;
  /** Absent: jobs get what the machine itself has. */
  readonly agents?: AgentStore;
  /** Opens what is left of an attempt to take its work out: nothing of it runs, and there is no way out. */
  reopen(attemptId: string): Promise<Sandbox>;
  /** Ends and removes what is left of one attempt. */
  remove(attemptId: string): Promise<void>;
  /** Gets an image ready for later jobs and copies the Node it contains into `folder`. */
  fetch?(image: string, folder: string): Promise<void>;
  /** Lets go of an image no version here needs any more, unless something else uses it. */
  discard?(image: string): Promise<void>;
  /** Runs a command in a throwaway sandbox like the ones jobs get. */
  probe(argv: string[]): Promise<RunResult>;
  /** Ends what an earlier run of this node left, by the node's own marks, and removes it. Files of `keep` stay. */
  sweep(keep?: string[]): Promise<number>;
};
