import { createServer, type AddressInfo } from "node:net";
import { pipeline } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "../config.ts";
import { PROXY_PORT, type Egress } from "../egress.ts";
import { networkEnvironment } from "../environment.ts";
import { must, run } from "../proc.ts";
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

const proxy = `http://127.0.0.1:${PROXY_PORT}`;
/** Tells the usual tools about the way out. Those that do not look here reach nothing. */
const throughProxy: Record<string, string> = {
  HTTP_PROXY: proxy,
  HTTPS_PROXY: proxy,
  http_proxy: proxy,
  https_proxy: proxy,
  NO_PROXY: "localhost,127.0.0.1,::1",
  no_proxy: "localhost,127.0.0.1,::1",
  // Node and Java have a proxy setting of their own.
  NODE_USE_ENV_PROXY: "1",
  JAVA_TOOL_OPTIONS: ["http", "https"]
    .map((s) => `-D${s}.proxyHost=127.0.0.1 -D${s}.proxyPort=${PROXY_PORT}`)
    .join(" "),
};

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
    // The machine's own handler would keep a crashed agent's memory, keys included.
    "--ulimit=core=0",
    // When the machine runs out of memory, jobs go before what else runs on it.
    "--oom-score-adj=500",
  ];

  /**
   * Without a network of its own a container has loopback only, and its leash is the way out. An
   * unfiltered one gets a network for itself, so jobs of one machine cannot reach each other.
   */
  const connect = async (attemptId: string, filtered: boolean): Promise<string> => {
    if (filtered) return "none";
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

  async function make(attemptId: string, egress: Egress | null): Promise<Sandbox> {
    const name = `lictory-shift-${attemptId}`;
    const paths = pathsIn("/shift");
    const network = await connect(attemptId, egress !== null);
    await call(["volume", "create", ...labels(attemptId), name]);
    const way = egress
      ? { SHIFT_PROXY_PORT: String(PROXY_PORT), ...throughProxy }
      : networkEnvironment();
    const inside: Record<string, string> = {
      HOME: paths.home,
      TMPDIR: paths.tmp,
      SHIFT_ATTEMPT: attemptId,
      SHIFT_CONTAINER: "1",
    };
    const command = [
      runtime,
      "run",
      "--interactive",
      "--rm",
      `--name=${name}`,
      ...confined,
      ...labels(attemptId),
      `--network=${network}`,
      `--mount=type=volume,src=${name},dst=/shift`,
      ...Object.entries(inside).map(([k, v]) => `--env=${k}=${v}`),
      // By name only: a proxy address may hold a password.
      ...Object.keys(way).map((k) => `--env=${k}`),
      config.SHIFT_NODE_IMAGE,
      ...leashCommand("node"),
    ];
    const leash = new Leash(command, { ...env, ...way }, (stream) =>
      egress ? egress.accept(stream) : stream.destroy(),
    );
    await leash.ready;
    // For the supervisor only the leash leads in, too: no port is published, so none can clash.
    const door = createServer({ allowHalfOpen: true }, (socket) => {
      socket.setNoDelay(true);
      pipeline(socket, leash.connect(ENGINE_PORT), socket, () => {});
    });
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
          ["node", ENGINE_IN_IMAGE, ...args(ENGINE_PORT, "127.0.0.1")],
          { PATH: path, ...way, ...inside, ...extra },
          paths.workspace,
        );
        await new Promise<void>((resolve, reject) =>
          door.once("error", reject).listen(0, "127.0.0.1", resolve),
        );
        return `http://127.0.0.1:${(door.address() as AddressInfo).port}`;
      },
      hubUrl: (url) => egress?.hubUrl(url) ?? url,
      stop: () => leash.stop(),
      async destroy() {
        door.close();
        await leash.drop();
        await clear(ofAttempt(attemptId));
      },
    };
  }

  const pull = async (image: string) => {
    const known = await run([runtime, "image", "inspect", image], {
      env,
      timeoutMs: 20_000,
      keepBytes: 1024,
    });
    if (known.code !== 0) await must([runtime, "pull", image], { env, timeoutMs: 30 * 60_000 });
  };

  return {
    isolation: "container",
    async fetch(image, folder) {
      await pull(image);
      const id = (await call(["create", `--label=${mine}`, image, "true"])).trim();
      try {
        const copy = (path: string) => call(["cp", "--follow-link", `${id}:${path}`, folder]);
        await copy("/usr/local/bin/node");
        // Node needs it and not every system has it.
        const cpu = process.arch === "arm64" ? "aarch64" : "x86_64";
        await copy(`/usr/lib/${cpu}-linux-gnu/libatomic.so.1`).catch(() => {});
      } finally {
        await call(["rm", "--force", id]);
      }
    },
    async check() {
      const version = await run([runtime, "version", "--format={{.Server.Version}}"], {
        env,
        timeoutMs: 20_000,
      }).catch((error: Error) => ({ code: 1, stdout: "", stderr: error.message }));
      if (version.code !== 0)
        throw new Error(
          `${runtime} does not answer: ${version.stderr.trim().slice(0, 300)}\nStart it, or set SHIFT_NODE_ISOLATION=process on a machine one team trusts.`,
        );
      await pull(config.SHIFT_NODE_IMAGE);
      // Finds out now, not in the first job, whether this machine can hold a job to its limits.
      const id = `check-${nodeId}-${process.pid}`;
      const network = await connect(id, config.SHIFT_NODE_EGRESS !== "open");
      const held = await run(
        [
          runtime,
          "run",
          "--rm",
          ...confined,
          ...labels(id),
          `--network=${network}`,
          config.SHIFT_NODE_IMAGE,
          "id",
          "-u",
        ],
        { env, timeoutMs: 120_000 },
      ).finally(() => clear(ofAttempt(id)));
      if (held.code !== 0)
        throw new Error(
          `A job's container does not start here: ${held.stderr.trim().slice(0, 600)}`,
        );
      if (held.stdout.trim() === "0")
        throw new Error(
          `Jobs would run as root in ${config.SHIFT_NODE_IMAGE}. End its Dockerfile with USER shift.`,
        );
    },
    open: (attemptId, egress = null) =>
      make(attemptId, egress).catch(async (error) => {
        await clear(ofAttempt(attemptId)).catch(() => {});
        throw error;
      }),
    // Without force it fails for an image in use, which is right.
    discard: async (image) =>
      void (await run([runtime, "image", "rm", image], { env, timeoutMs: 120_000 })),
    remove: async (attemptId) => void (await clear(ofAttempt(attemptId))),
    probe: (argv) =>
      run(
        [
          runtime,
          "run",
          "--rm",
          ...confined,
          `--label=${mine}`,
          "--network=none",
          // A home to write to, as in a job. Some agents do not even name their version without one.
          "--volume=/shift",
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
