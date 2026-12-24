import { createServer, type AddressInfo } from "node:net";
import { pipeline } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { rootCertificates } from "node:tls";
import { ownAuthorities, trusting } from "../authorities.ts";
import type { Config } from "../config.ts";
import { PROXY_PORT, type Egress } from "../egress.ts";
import { networkEnvironment } from "../environment.ts";
import { must, run } from "../proc.ts";
import { JobError } from "../workspace.ts";
import { agentVolumes, type AgentId } from "./agent-volumes.ts";
import { Leash, leashCommand, SandboxTimeout } from "./leash.ts";
import { adapt, refresh, TOOLS } from "./own-image.ts";
import { pathsIn, SandboxGone, type Needs, type Sandbox, type SandboxHost } from "./sandbox.ts";
import { startServices } from "./services.ts";

export const ENGINE_IN_IMAGE = "/opt/engine/apps/server/dist/bin.mjs";
const ENGINE_PORT = 3773;
const LABEL = "sh.lictory.shift";
/** On a job's volume: the image its files belong to. */
const IMAGE = `${LABEL}.image`;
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
  // Yarn 2 and later reads only these.
  YARN_HTTP_PROXY: proxy,
  YARN_HTTPS_PROXY: proxy,
  // Corepack gets Yarn from a host of its own otherwise, which is no package registry.
  COREPACK_NPM_REGISTRY: "https://registry.npmjs.org",
  // Node and Java have a proxy setting of their own.
  NODE_USE_ENV_PROXY: "1",
  JAVA_TOOL_OPTIONS: ["http", "https"]
    .map((s) => `-D${s}.proxyHost=127.0.0.1 -D${s}.proxyPort=${PROXY_PORT}`)
    .join(" "),
};
/** Maven asks neither the environment nor Java. */
const mavenSettings = `<settings><proxies>${["http", "https"]
  .map(
    (s) =>
      `<proxy><id>shift-${s}</id><active>true</active><protocol>${s}</protocol><host>127.0.0.1</host><port>${PROXY_PORT}</port><nonProxyHosts>localhost|127.0.0.1</nonProxyHosts></proxy>`,
  )
  .join("")}</proxies></settings>\n`;

/** An image jobs run in, and where it has what Shift needs. */
type Image = { name: string; node: string; engine: string; mounts: string[] };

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
  const authorities = ownAuthorities();
  const call = (args: string[]) => must([runtime, ...args], { env, timeoutMs: 120_000 });
  const mine = `${LABEL}.node=${nodeId}`;
  const nameOf = (attemptId: string) => `lictory-shift-${attemptId}`;
  const ofAttempt = (attemptId: string) => `${LABEL}.attempt=${attemptId}`;
  const labels = (attemptId: string) => [`--label=${mine}`, `--label=${ofAttempt(attemptId)}`];

  /** For a job and for each of its services. */
  const held = [
    ...(config.SHIFT_NODE_OCI_RUNTIME ? [`--runtime=${config.SHIFT_NODE_OCI_RUNTIME}`] : []),
    "--init",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    `--cpus=${config.SHIFT_NODE_CPUS}`,
    // The machine's own handler would keep a crashed agent's memory, keys included.
    "--ulimit=core=0",
    // When the machine runs out of memory, jobs go before what else runs on it.
    "--oom-score-adj=500",
  ];
  const confined = [
    ...held,
    "--read-only",
    `--pids-limit=${config.SHIFT_NODE_PIDS}`,
    `--memory=${config.SHIFT_NODE_MEMORY_MB}m`,
    // No swap on top, or the limit would only make the machine slow.
    `--memory-swap=${config.SHIFT_NODE_MEMORY_MB}m`,
    // Java loads its native libraries from here, so what is in it may run, as anywhere else inside.
    "--tmpfs=/tmp:rw,exec,nosuid,nodev,size=1g,mode=1777",
    "--log-driver=none",
  ];

  /**
   * Without a network of its own a container has loopback only, and its leash is the way out. An
   * unfiltered one gets a network for itself, so jobs of one machine cannot reach each other.
   */
  const connect = async (attemptId: string, filtered: boolean): Promise<string> => {
    if (filtered) return "none";
    const name = nameOf(attemptId);
    const apart = runtime === "podman" ? ["--opt=isolate=strict"] : [];
    await call(["network", "create", ...labels(attemptId), ...apart, name]);
    return name;
  };

  const list = async (args: string[], label: string) =>
    (await call([...args, "--quiet", `--filter=label=${label}`])).split("\n").filter(Boolean);
  /** Ends and removes everything with a label, but the volumes of `keep`. Returns how many containers there were. */
  async function clear(label: string, keep: string[] = []): Promise<number> {
    const kept = new Set(keep.map(nameOf));
    const ended = new Set<string>();
    for (let tries = 0; ; tries++) {
      const containers = await list(["ps", "--all"], label);
      const volumes = (await list(["volume", "ls"], label)).filter((name) => !kept.has(name));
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

  const theirs = {
    label: mine,
    call,
    run: (args: string[], minutes: number) =>
      run([runtime, ...args], { env, timeoutMs: minutes * 60_000 }),
  };
  const usual: Image = {
    name: config.SHIFT_NODE_IMAGE,
    node: "node",
    engine: ENGINE_IN_IMAGE,
    mounts: [],
  };
  /** Shift's own programs in a volume that jobs with another image share. They cannot write to it. */
  const toolsOf = (id: string) => `lictory-shift-tools-${id.replace("sha256:", "").slice(0, 16)}`;
  const idOf = async (image: string) =>
    (await call(["image", "inspect", "--format={{.Id}}", image])).trim();
  let tools: Promise<string> | null = null;
  async function fillTools(): Promise<string> {
    const volume = toolsOf(await idOf(config.SHIFT_NODE_IMAGE));
    // An empty volume starts as a copy of what the image has there.
    await must(
      [
        runtime,
        "run",
        "--rm",
        "--network=none",
        `--label=${mine}`,
        `--mount=type=volume,src=${volume},dst=${TOOLS}`,
        config.SHIFT_NODE_IMAGE,
        "test",
        "-f",
        `${TOOLS}/engine/apps/server/dist/bin.mjs`,
      ],
      { env, timeoutMs: 10 * 60_000 },
    );
    return volume;
  }
  async function own(image: string): Promise<Image> {
    // Looked at for every job, since cleaning up Docker may take the volume, but filled only once at a time.
    tools ??= fillTools().finally(() => (tools = null));
    const [volume, name] = await Promise.all([tools, adapt(theirs, image)]);
    return {
      name,
      node: `${TOOLS}/bin/node`,
      engine: `${TOOLS}/engine/apps/server/dist/bin.mjs`,
      mounts: [`--mount=type=volume,src=${volume},dst=${TOOLS},readonly`],
    };
  }

  const store = agentVolumes({
    label: `${LABEL}.holder=${nodeId}`,
    nodeId,
    call,
    run: theirs.run,
    confined: (args, argv, options) =>
      run(
        [
          runtime,
          "run",
          "--rm",
          ...confined,
          `--label=${mine}`,
          ...args,
          config.SHIFT_NODE_IMAGE,
          ...argv,
        ],
        { ...options, env: { ...env, ...options.env } },
      ),
  });

  /** `old`: its volume is there from before, and only the work in it matters. */
  async function make(
    attemptId: string,
    egress: Egress | null,
    image: Image,
    agents: readonly AgentId[] = [],
    old = false,
  ): Promise<Sandbox> {
    // Before anything is made: it may be gone.
    const installed = await store.mounts(agents);
    const name = nameOf(attemptId);
    const paths = pathsIn("/shift");
    const network = old ? "none" : await connect(attemptId, egress !== null);
    if (!old)
      await call([
        "volume",
        "create",
        ...labels(attemptId),
        `--label=${IMAGE}=${JSON.stringify(image)}`,
        name,
      ]);
    const way = egress
      ? { SHIFT_PROXY_PORT: String(PROXY_PORT), ...throughProxy }
      : networkEnvironment();
    const inside: Record<string, string> = {
      HOME: paths.home,
      TMPDIR: paths.tmp,
      SHIFT_ATTEMPT: attemptId,
      SHIFT_CONTAINER: "1",
      ...(authorities && trusting("/shift/ca.pem")),
    };
    const command = (recover = old) => [
      runtime,
      "run",
      "--interactive",
      "--rm",
      `--name=${name}`,
      ...confined,
      ...labels(attemptId),
      `--network=${recover ? "none" : network}`,
      `--mount=type=volume,src=${name},dst=/shift`,
      ...Object.entries(inside).map(([k, v]) => `--env=${k}=${v}`),
      // By name only: a proxy address may hold a password.
      ...(recover ? ["--pull=never"] : Object.keys(way).map((k) => `--env=${k}`)),
      ...image.mounts,
      // Saving what is left takes no agent.
      ...(recover ? [] : installed),
      image.name,
      ...leashCommand(image.node),
    ];
    let leash = new Leash(command(), { ...env, ...way }, (stream) =>
      egress ? egress.accept(stream) : stream.destroy(),
    );
    await leash.ready;
    // For the supervisor only the leash leads in, too: no port is published, so none can clash.
    const door = createServer({ allowHalfOpen: true }, (socket) => {
      socket.setNoDelay(true);
      pipeline(socket, leash.connect(ENGINE_PORT), socket, () => {});
    });
    await call(["exec", name, "mkdir", "-p", "-m", "0700", ...Object.values(paths).slice(1)]);
    if (authorities && !old) {
      // A small image may have no public authorities, or keep them elsewhere. Then it gets those of Node.
      const write =
        "f=/etc/ssl/certs/ca-certificates.crt; if [ -s $f ]; then cat $f - > /shift/ca.pem; else exit 3; fi";
      const put = (script: string, stdin: string) =>
        run([runtime, "exec", "--interactive", name, "sh", "-c", script], {
          env,
          timeoutMs: 120_000,
          stdin,
        });
      let { code, stderr } = await put(write, authorities);
      if (code === 3)
        ({ code, stderr } = await put(
          "cat > /shift/ca.pem",
          [...rootCertificates, authorities].join("\n"),
        ));
      if (code !== 0) throw new Error(stderr.trim());
    }
    const exec = (argv: string[], cwd?: string, names: string[] = []) => [
      runtime,
      "exec",
      "--interactive",
      ...(cwd ? [`--workdir=${cwd}`] : []),
      ...names.map((k) => `--env=${k}`),
      name,
      ...argv,
    ];
    if (egress)
      await must(
        exec([
          "sh",
          "-c",
          'mkdir -m 0700 "$1/.m2" && cat > "$1/.m2/settings.xml"',
          "sh",
          paths.home,
        ]),
        { env, timeoutMs: 60_000, stdin: mavenSettings },
      );
    return {
      isolation: "container",
      paths,
      engine: [image.node, image.engine],
      ended: leash.ended,
      output: () => leash.output,
      run: (argv, options = {}) => {
        const { timeoutMs } = options;
        // Ending the client would leave the command running in the container.
        const bounded = timeoutMs
          ? ["timeout", "--kill-after=5", String(Math.ceil(timeoutMs / 1000)), ...argv]
          : argv;
        const given = options.env ?? {};
        const clash = Object.keys(given).find((k) => k === "PATH" || CLIENT.includes(k));
        if (clash) throw new Error(`${clash} is the container client's own.`);
        return run(exec(bounded, options.cwd ?? paths.workspace, Object.keys(given)), {
          ...options,
          cwd: undefined,
          // By name in the arguments, which everybody on this machine can read.
          env: { ...env, ...given },
          timeoutMs: timeoutMs && timeoutMs + 15_000,
          stdin: options.stdin ?? "",
        });
      },
      command: (argv) => [...client, ...exec(argv)],
      async start(args, extra, preload) {
        leash.start(
          [
            image.node,
            ...(preload ? [`--import=file://${preload}`] : []),
            image.engine,
            ...args(ENGINE_PORT, "127.0.0.1"),
          ],
          { ...extra },
          paths.workspace,
        );
        await new Promise<void>((resolve, reject) =>
          door.once("error", reject).listen(0, "127.0.0.1", resolve),
        );
        return `http://127.0.0.1:${(door.address() as AddressInfo).port}`;
      },
      hubUrl: (url) => egress?.hubUrl(url) ?? url,
      freeze: async (still) => void (await call([still ? "pause" : "unpause", name])),
      async starved() {
        const events = await run(exec(["cat", "/sys/fs/cgroup/memory.events"]), {
          env,
          timeoutMs: 15_000,
        }).catch(() => null);
        return /^oom_kill [1-9]/m.test(events?.stdout ?? "");
      },
      stop: () => leash.stop(),
      async recover() {
        // An engine alone can die, leaving its sandbox usable. If both died, mount the
        // existing volume with the same limits, without the agent or a way out.
        if (leash.child.exitCode === null && leash.child.signalCode === null) return;
        if (!(await list(["volume", "ls"], ofAttempt(attemptId))).includes(name))
          throw new SandboxGone("The job's volume is gone.");
        // Docker may have ended it and not removed it.
        await run([runtime, "rm", "--force", name], { env, timeoutMs: 60_000 });
        leash = new Leash(command(true), env);
        await leash.ready;
      },
      async destroy(leave) {
        door.close();
        await leash.drop();
        await clear(ofAttempt(attemptId), leave ? [attemptId] : []);
      },
    };
  }

  /** Starts in the project's image, and says what is wrong with it when it cannot. */
  async function inOwn(
    { name, optional }: NonNullable<Needs["image"]>,
    admit: (image: string) => void,
    open: (image: Image) => Promise<Sandbox>,
    { say }: Needs,
  ): Promise<Sandbox> {
    try {
      admit(name);
      const image = await own(name);
      const sandbox = await open(image).catch((error: Error) => {
        if (error instanceof SandboxTimeout) throw error;
        throw new Error(
          `Shift's programs do not run in it. It has to be a Linux image with glibc, such as Debian 12, Ubuntu 22.04 or newer. ${error.message.slice(-300)}`,
        );
      });
      const lacks = await sandbox.run(
        ["sh", "-c", "for p in git tar gzip timeout; do command -v $p >/dev/null || echo $p; done"],
        { cwd: sandbox.paths.root, timeoutMs: 30_000 },
      );
      if (lacks.code === 0 && !lacks.stdout.trim()) return sandbox;
      await sandbox.destroy();
      throw new Error(
        `It lacks ${lacks.stdout.trim().split("\n").join(", ") || "a shell"}. Add it.`,
      );
    } catch (error) {
      if (error instanceof SandboxTimeout) throw error;
      const why = (error as Error).message;
      if (!optional) throw new JobError(`The project's image ${name} cannot be used. ${why}`);
      say(
        `The image of the repository's dev container (${name}) cannot be used, so the job runs in Shift's. ${why}`,
      );
      return open(usual);
    }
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
    agents: store,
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
          `${runtime} does not answer: ${version.stderr.trim().slice(0, 300)}\nStart it, and let this user use it.`,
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
    async open(attemptId, egress = null, needs = null, agents = []) {
      const admit = (image: string) => {
        const why = egress?.refusesImage(image);
        if (why) throw new Error(why);
      };
      const once = (image: Image) =>
        make(attemptId, egress, image, agents).catch(async (error) => {
          await clear(ofAttempt(attemptId)).catch(() => {});
          throw error;
        });
      const sandbox = await (needs?.image ? inOwn(needs.image, admit, once, needs) : once(usual));
      if (needs?.services.length)
        await startServices(
          {
            run: theirs.run,
            refresh: async (image) => (admit(image), refresh(theirs, image)),
            job: `lictory-shift-${attemptId}`,
            held,
            labels: labels(attemptId),
            sandbox,
          },
          needs.services,
        ).catch(async (error: Error) => {
          await sandbox.destroy();
          throw new JobError(error.message);
        });
      return sandbox;
    },
    // Without force it fails for an image in use, which is right.
    async discard(image) {
      const id = await idOf(image).catch(() => null);
      const gone = await run([runtime, "image", "rm", image], { env, timeoutMs: 120_000 });
      if (id && gone.code === 0) await theirs.run(["volume", "rm", toolsOf(id)], 2);
    },
    async reopen(attemptId) {
      await clear(ofAttempt(attemptId), [attemptId]);
      const name = nameOf(attemptId);
      if (!(await list(["volume", "ls"], ofAttempt(attemptId))).includes(name))
        throw new SandboxGone("The job's volume is gone.");
      const label = await call([
        "volume",
        "inspect",
        `--format={{index .Labels "${IMAGE}"}}`,
        name,
      ]);
      const image = JSON.parse(label) as Image;
      const here = await idOf(image.name).catch(() => null);
      return make(attemptId, null, here ? image : usual, [], true);
    },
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
    sweep: (keep) => clear(mine, keep),
  };
}
