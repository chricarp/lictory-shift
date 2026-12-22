import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "../config.ts";
import { networkEnvironment } from "../environment.ts";
import { freePort, must, run } from "../proc.ts";
import { Leash, leashCommand } from "./leash.ts";
import { pathsIn, type Sandbox, type SandboxHost } from "./sandbox.ts";

export const ENGINE_IN_IMAGE = "/opt/engine/apps/server/dist/bin.mjs";
const ENGINE_PORT = 3773;
const LABEL = "sh.lictory.shift";
/** What tells Docker's and Podman's client where its server is. */
const CLIENT = [
  "HOME",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_HOME",
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_CONFIG",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
  "CONTAINER_HOST",
  "CONTAINER_CONNECTION",
  "CONTAINER_SSHKEY",
];

/**
 * One container per attempt, made only from what this file writes. The one mount is a volume of its
 * own; the node's folders, its environment and the container runtime's socket are never inside.
 */
export function containerHost(input: { config: Config; nodeId: string }): SandboxHost {
  const { config, nodeId } = input;
  const runtime = config.SHIFT_NODE_RUNTIME;
  // The runtime's client needs its user's settings; it gets nothing of ours.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k, v]) => v !== undefined && !k.startsWith("SHIFT_")),
  ) as Record<string, string>;
  /** Git's transport passes no environment on, so the client's address goes along. Holds no secret. */
  const client = [
    "/usr/bin/env",
    ...Object.entries(env)
      .filter(([k]) => CLIENT.includes(k))
      .map(([k, v]) => `${k}=${v}`),
  ];
  const call = (args: string[]) => must([runtime, ...args], { env, timeoutMs: 120_000 });
  const mine = `${LABEL}.node=${nodeId}`;
  const ofAttempt = (attemptId: string) => `${LABEL}.attempt=${attemptId}`;
  const labels = (attemptId: string) => [`--label=${mine}`, `--label=${ofAttempt(attemptId)}`];

  const confined = [
    "--init",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    `--pids-limit=${config.SHIFT_NODE_PIDS}`,
    `--memory=${config.SHIFT_NODE_MEMORY_MB}m`,
    // No swap on top, or the limit would only make the machine slow.
    `--memory-swap=${config.SHIFT_NODE_MEMORY_MB}m`,
    `--cpus=${config.SHIFT_NODE_CPUS}`,
    "--tmpfs=/tmp:rw,nosuid,nodev,size=1g,mode=1777",
    "--log-driver=none",
  ];

  /**
   * A network for one container, so jobs of the same machine cannot reach each other's engines.
   * Containers on one shared network can only be kept apart where the kernel filters bridges.
   */
  const connect = async (attemptId: string): Promise<string> => {
    if (config.SHIFT_NODE_NETWORK) return config.SHIFT_NODE_NETWORK;
    const name = `lictory-shift-${attemptId}`;
    const apart = runtime === "podman" ? ["--opt=isolate=strict"] : [];
    await call(["network", "create", ...labels(attemptId), ...apart, name]);
    return name;
  };

  const list = async (args: string[], label: string) =>
    (await call([...args, "--quiet", `--filter=label=${label}`])).split("\n").filter(Boolean);
  /** Ends and removes everything with a label. Returns how many containers there were. */
  async function clear(label: string): Promise<number> {
    const ended = new Set<string>();
    for (let tries = 0; ; tries++) {
      const containers = await list(["ps", "--all"], label);
      const volumes = await list(["volume", "ls"], label);
      const networks = await list(["network", "ls"], label);
      if (!containers.length && !volumes.length && !networks.length) return ended.size;
      for (const id of containers) ended.add(id);
      let said = "";
      // Removing what the runtime is already removing fails, and what it still uses too: look again.
      for (const args of [
        containers.length && ["rm", "--force", "--volumes", ...containers],
        volumes.length && ["volume", "rm", "--force", ...volumes],
        networks.length && ["network", "rm", ...networks],
      ])
        if (args) said += (await run([runtime, ...args], { env, timeoutMs: 120_000 })).stderr;
      if (tries === 60) throw new Error(`Could not remove a sandbox: ${said.trim().slice(-600)}`);
      if (said) await sleep(500);
    }
  }

  async function make(attemptId: string): Promise<Sandbox> {
    const name = `lictory-shift-${attemptId}`;
    const paths = pathsIn("/shift");
    const network = await connect(attemptId);
    await call(["volume", "create", ...labels(attemptId), name]);
    const inside: Record<string, string> = {
      HOME: paths.home,
      TMPDIR: paths.tmp,
      SHIFT_ATTEMPT: attemptId,
      SHIFT_CONTAINER: "1",
    };
    // Rootless Docker chooses ports without seeing which ones the machine uses, so we do.
    const hang = async (port: number) => {
      const leash = new Leash(command(port), env);
      await leash.ready;
      return leash;
    };
    const command = (port: number) => [
      runtime,
      "run",
      "--interactive",
      "--rm",
      `--name=${name}`,
      ...confined,
      ...labels(attemptId),
      `--network=${network}`,
      `--publish=127.0.0.1:${port}:${ENGINE_PORT}`,
      `--mount=type=volume,src=${name},dst=/shift`,
      ...Object.entries(inside).map(([k, v]) => `--env=${k}=${v}`),
      // By name only: a proxy address may hold a password.
      ...Object.keys(networkEnvironment()).map((k) => `--env=${k}`),
      config.SHIFT_NODE_IMAGE,
      ...leashCommand("node"),
    ];
    let leash: Leash;
    let port: number;
    for (let tries = 1; ; tries++)
      try {
        port = await freePort();
        leash = await hang(port);
        break;
      } catch (error) {
        if (tries === 5 || !/address already in use|port is already allocated/.test(String(error)))
          throw error;
        await run([runtime, "rm", "--force", name], { env, timeoutMs: 60_000 });
      }
    await call(["exec", name, "mkdir", "-p", "-m", "0700", ...Object.values(paths).slice(1)]);
    const exec = (argv: string[], cwd?: string, extra: Record<string, string> = {}) => [
      runtime,
      "exec",
      "--interactive",
      ...(cwd ? [`--workdir=${cwd}`] : []),
      ...Object.entries(extra).map(([k, v]) => `--env=${k}=${v}`),
      name,
      ...argv,
    ];
    return {
      isolation: "container",
      paths,
      engine: ["node", ENGINE_IN_IMAGE],
      ended: leash.ended,
      output: () => leash.output,
      run: (argv, options = {}) => {
        const { timeoutMs } = options;
        // Ending the client would leave the command running in the container.
        const bounded = timeoutMs
          ? ["timeout", "--kill-after=5", String(Math.ceil(timeoutMs / 1000)), ...argv]
          : argv;
        return run(exec(bounded, options.cwd ?? paths.workspace, options.env), {
          ...options,
          cwd: undefined,
          env,
          timeoutMs: timeoutMs && timeoutMs + 15_000,
          stdin: options.stdin ?? "",
        });
      },
      command: (argv) => [...client, ...exec(argv)],
      async start(args, extra) {
        const path = (await call(["exec", name, "printenv", "PATH"])).trim();
        leash.start(
          ["node", ENGINE_IN_IMAGE, ...args(ENGINE_PORT, "0.0.0.0")],
          { PATH: path, ...networkEnvironment(), ...inside, ...extra },
          paths.workspace,
        );
        return `http://127.0.0.1:${port}`;
      },
      stop: () => leash.stop(),
      async destroy() {
        await leash.drop();
        await clear(ofAttempt(attemptId));
      },
    };
  }

  return {
    isolation: "container",
    async check() {
      const version = await run([runtime, "version", "--format={{.Server.Version}}"], {
        env,
        timeoutMs: 20_000,
      }).catch((error: Error) => ({ code: 1, stdout: "", stderr: error.message }));
      if (version.code !== 0)
        throw new Error(
          `${runtime} does not answer: ${version.stderr.trim().slice(0, 300)}\nStart it, or set SHIFT_NODE_ISOLATION=process on a machine one team trusts.`,
        );
      const image = await run([runtime, "image", "inspect", config.SHIFT_NODE_IMAGE], {
        env,
        timeoutMs: 20_000,
        keepBytes: 1024,
      });
      if (image.code !== 0)
        await must([runtime, "pull", config.SHIFT_NODE_IMAGE], { env, timeoutMs: 30 * 60_000 });
      // Finds out now, not in the first job, whether this machine can hold a job to its limits.
      const id = `check-${nodeId}-${process.pid}`;
      const network = await connect(id);
      const held = await run(
        [
          runtime,
          "run",
          "--rm",
          ...confined,
          ...labels(id),
          `--network=${network}`,
          config.SHIFT_NODE_IMAGE,
          "true",
        ],
        { env, timeoutMs: 120_000 },
      ).finally(() => clear(ofAttempt(id)));
      if (held.code !== 0)
        throw new Error(
          `A job's container does not start here: ${held.stderr.trim().slice(0, 600)}`,
        );
    },
    open: (attemptId) =>
      make(attemptId).catch(async (error) => {
        await clear(ofAttempt(attemptId)).catch(() => {});
        throw error;
      }),
    probe: (argv) =>
      run(
        [
          runtime,
          "run",
          "--rm",
          ...confined,
          `--label=${mine}`,
          "--network=none",
          config.SHIFT_NODE_IMAGE,
          ...argv,
        ],
        {
          env,
          timeoutMs: 60_000,
        },
      ),
    sweep: () => clear(mine),
  };
}
