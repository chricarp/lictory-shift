import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { plainEnvironment } from "../environment.ts";
import { freePort, run } from "../proc.ts";
import { Leash, leashCommand } from "./leash.ts";
import { pathsIn, SandboxGone, type Needs, type Sandbox, type SandboxHost } from "./sandbox.ts";
import { JobError } from "../workspace.ts";

const marks = (nodeId: string, attemptId: string) => ({
  SHIFT_NODE_ID: nodeId,
  SHIFT_ATTEMPT: attemptId,
});

/** Processes this user started that carry a mark in their environment. Linux only. */
function marked(mark: string): number[] {
  if (process.platform !== "linux") return [];
  return readdirSync("/proc").flatMap((pid) => {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) return [];
    try {
      return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(mark)
        ? [Number(pid)]
        : [];
    } catch {
      return [];
    }
  });
}
async function endMarked(mark: string): Promise<number> {
  const ended = new Set<number>();
  for (let round = 0; round < 50; round++) {
    const alive = marked(mark);
    if (!alive.length) break;
    for (const pid of alive) {
      ended.add(pid);
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    await sleep(20);
  }
  return ended.size;
}

/** Separate processes and folders of one user. Keeps honest agents apart and holds no hostile one. */
export function processHost(input: { dir: string; nodeId: string; engine: string }): SandboxHost {
  const { dir, nodeId } = input;
  const environment = (attemptId: string, root: string) => ({
    ...plainEnvironment(),
    HOME: pathsIn(root).home,
    TMPDIR: pathsIn(root).tmp,
    ...marks(nodeId, attemptId),
  });

  async function remove(attemptId: string) {
    await endMarked(`SHIFT_ATTEMPT=${attemptId}`);
    await rm(join(dir, attemptId), { recursive: true, force: true, maxRetries: 5 });
  }

  async function open(attemptId: string, _: unknown, needs?: Needs | null): Promise<Sandbox> {
    if (needs?.image || needs?.services.length)
      throw new JobError(
        "This project has its own image or services. This machine runs jobs without containers: use one with Docker.",
      );
    const root = join(dir, attemptId);
    const paths = pathsIn(root);
    for (const path of Object.values(paths)) await mkdir(path, { recursive: true, mode: 0o700 });
    const base = environment(attemptId, root);
    const leash = new Leash(leashCommand(process.execPath), base);
    await leash.ready;
    return {
      isolation: "process",
      paths,
      engine: [process.execPath, input.engine],
      ended: leash.ended,
      output: () => leash.output,
      run: (argv, options = {}) =>
        run(argv, {
          ...options,
          cwd: options.cwd ?? paths.workspace,
          env: { ...base, ...options.env },
        }),
      // `env -i` because git would hand its own environment on.
      command: (argv) => [
        "/usr/bin/env",
        "-i",
        ...Object.entries(base).map(([k, v]) => `${k}=${v}`),
        ...argv,
      ],
      async start(args, env, preload) {
        const port = await freePort();
        leash.start(
          [
            process.execPath,
            ...(preload ? [`--import=${pathToFileURL(preload)}`] : []),
            input.engine,
            ...args(port, "127.0.0.1"),
          ],
          { ...base, ...env },
          paths.workspace,
        );
        return `http://127.0.0.1:${port}`;
      },
      hubUrl: (url) => url,
      async freeze(still) {
        // Twice: something may have been starting something else. Never the leash, which ends all of
        // them when this node is killed meanwhile.
        for (let round = 0; round < 2; round++)
          for (const pid of marked(`SHIFT_ATTEMPT=${attemptId}`))
            try {
              if (pid === leash.child.pid) continue;
              process.kill(pid, still ? "SIGSTOP" : "SIGCONT");
            } catch {
              // Already gone.
            }
      },
      // Without a limit of its own nothing tells whose memory it was.
      starved: async () => false,
      stop: () => leash.stop(),
      async destroy(leave) {
        await leash.drop();
        await (leave ? endMarked(`SHIFT_ATTEMPT=${attemptId}`) : remove(attemptId));
      },
    };
  }

  return {
    isolation: "process",
    async check() {
      const engine = await run([process.execPath, input.engine, "--version"], {
        env: plainEnvironment(),
        timeoutMs: 30_000,
      });
      if (engine.code !== 0)
        throw new Error(`No T3 Code server at ${input.engine}. Set SHIFT_ENGINE to its bin.mjs.`);
    },
    open,
    async reopen(attemptId) {
      await endMarked(`SHIFT_ATTEMPT=${attemptId}`);
      if (!existsSync(pathsIn(join(dir, attemptId)).workspace)) throw new SandboxGone();
      return open(attemptId, null);
    },
    remove,
    probe: (argv) => run(argv, { env: plainEnvironment(), timeoutMs: 30_000 }),
    async sweep(keep = []) {
      const ended = await endMarked(`SHIFT_NODE_ID=${nodeId}`);
      for (const name of await readdir(dir).catch(() => []))
        if (!keep.includes(name))
          await rm(join(dir, name), { recursive: true, force: true, maxRetries: 5 });
      return ended;
    },
  };
}
