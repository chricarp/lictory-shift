import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { codingTool } from "@lictory/shift-contracts/profiles";
import { agent, agentVersions } from "@lictory/shift-hub/db/schema";
import { createEnrollment } from "@lictory/shift-hub/domain/fleet";
import { startJob } from "@lictory/shift-hub/domain/jobs";
import { readJob, readJobEvents } from "@lictory/shift-hub/domain/views";
import { addOrganization, openWorld } from "@lictory/shift-hub/test/world";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, vi } from "vitest";

// Real engines on a busy machine: only a run that hangs should hit this.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 60_000 });

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

export async function until<T>(
  what: string,
  look: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  ms = 60_000,
): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const found = await look();
    if (found) return found;
    if (Date.now() > end) throw new Error(`Waited ${ms / 1000} s for: ${what}`);
    await sleep(100);
  }
}

/** A hub in its own process, a bare repository and as many nodes as a test starts. */
export async function openFactory(
  leaseSeconds: number,
  env: Record<string, string> = {},
  httpTools = false,
) {
  const dir = mkdtempSync(join(tmpdir(), "shift-e2e-"));
  writeFileSync(
    join(dir, "copilot"),
    `#!/bin/sh\nexec "${process.execPath}" "${path("agent.mjs")}" "$@" ${httpTools ? "--http-tools" : ""}\n`,
    { mode: 0o755 },
  );
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const { hub, url: database } = await openWorld({ SHIFT_URL: url });
  const children = new Set<ChildProcess>();
  const plain = {
    PATH: `${dir}:${process.env.PATH}`,
    ...(process.env.LD_LIBRARY_PATH && { LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH }),
  };
  const latest = new Map<string, { child: ChildProcess; log: string }>();
  const launch = (name: string, script: string, env: Record<string, string>) => {
    const child = spawn(process.execPath, [script], {
      env: { ...plain, HOME: dir, ...env },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const started = { child, log: "" };
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => (started.log += String(chunk)));
    children.add(child);
    latest.set(name, started);
    child.once("exit", () => children.delete(child));
    return started;
  };
  afterEach(({ task }) => {
    if (task.result?.state === "fail")
      for (const [name, { log }] of latest) console.log(`--- ${name}\n${log.slice(-6000)}`);
  });
  afterAll(async () => {
    const left = [...children];
    for (const child of left) child.kill("SIGCONT");
    for (const child of left) child.kill("SIGTERM");
    await Promise.race([
      Promise.all(left.map((c) => new Promise((resolve) => c.once("exit", resolve)))),
      sleep(15_000),
    ]);
    for (const child of children) child.kill("SIGKILL");
    // A killed node's engines end by themselves a moment later and may still write.
    await until("the engines to end", () => !engines().length, 10_000).catch(() => {});
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  /** Processes of any attempt of this test, by the folder they were started with. */
  const engines = () =>
    readdirSync("/proc").filter((pid) => {
      if (!/^\d+$/.test(pid)) return false;
      try {
        const env = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
        return (
          env.some((e) => e.startsWith("SHIFT_ATTEMPT=")) &&
          env.some((e) => e.startsWith(`HOME=${dir}/`))
        );
      } catch {
        return false;
      }
    });

  const serve = async (more: Record<string, string> = {}) => {
    const server = launch("hub", path("../hub/src/main.ts"), {
      SHIFT_URL: url,
      SHIFT_PORT: String(port),
      SHIFT_DATABASE_URL: database,
      SHIFT_SECRET: hub.config.SHIFT_SECRET,
      SHIFT_ENCRYPTION_KEY: hub.config.SHIFT_ENCRYPTION_KEY,
      SHIFT_LOCAL_REPOSITORIES: "true",
      SHIFT_LEASE_SECONDS: String(leaseSeconds),
      ...more,
    });
    await until("the hub", () => {
      if (server.child.exitCode !== null) {
        // Before the tests are known no hook cleans up.
        rmSync(dir, { recursive: true, force: true });
        throw new Error(server.log);
      }
      return server.log.includes("is ready");
    });
    return server.child;
  };
  let server = await serve(env);
  const end = async (signal: NodeJS.Signals) => {
    const gone = new Promise((resolve) => server.once("exit", resolve));
    server.kill(signal);
    await gone;
  };

  const repository = join(dir, "payments.git");
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...plain,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Ada",
        GIT_AUTHOR_EMAIL: "ada@example.test",
        GIT_COMMITTER_NAME: "Ada",
        GIT_COMMITTER_EMAIL: "ada@example.test",
      },
    }).trim();
  const seed = join(dir, "seed");
  git("init", "--quiet", "--initial-branch=main", seed);
  writeFileSync(join(seed, "README.md"), "# Payments\n");
  writeFileSync(join(seed, ".gitignore"), "ignored/\n");
  git("-C", seed, "add", "--all");
  git("-C", seed, "commit", "--quiet", "--message", "Start");
  git("clone", "--quiet", "--bare", seed, repository);

  const org = await addOrganization(hub, {
    repository: {
      connectionId: null,
      fullName: "acme/payments",
      cloneUrl: `file://${repository}`,
    },
  });
  await hub.db.update(agent).set({ codingTool: "copilot" }).where(eq(agent.id, org.agentId));
  // The agent here is a script. Nothing asks npm for the vendors' own, and no machine installs them.
  const nextCheckAt = new Date(Date.now() + 86_400_000);
  await hub.db
    .insert(agentVersions)
    .values(
      codingTool.options.map((tool) => ({ organizationId: org.organizationId, tool, nextCheckAt })),
    )
    .onConflictDoUpdate({
      target: [agentVersions.organizationId, agentVersions.tool],
      set: { nextCheckAt, releases: [] },
    });

  return {
    hub,
    org,
    url,
    dir,
    engines,
    /** Another hub on the same address and database, as after an upgrade. */
    async restartHub(more: Record<string, string>) {
      await end("SIGTERM");
      server = await serve({ ...env, ...more });
    },
    /** Kills the hub. The answer starts it again. */
    async loseHub() {
      await end("SIGKILL");
      return async () => void (server = await serve(env));
    },
    /** Puts files on the base branch, as a person who merges does. */
    commit(files: Record<string, string>) {
      git("-C", seed, "pull", "--quiet", repository, "main");
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(seed, name)), { recursive: true });
        writeFileSync(join(seed, name), text);
      }
      git("-C", seed, "add", "--all");
      git("-C", seed, "commit", "--quiet", "--message", "Change");
      git("-C", seed, "push", "--quiet", repository, "HEAD:main");
    },
    /** Runs git on the host's copy of the repository. */
    git: (...args: (string | null)[]) => git("-C", repository, ...args.map(String)),
    file: (ref: string | null, name: string) => git("-C", repository, "show", `${ref}:${name}`),
    async node(name: string, over: Record<string, string> = {}) {
      const { token } = await createEnrollment(hub, org.owner, org.poolId);
      const home = join(dir, name);
      const env = {
        SHIFT_URL: url,
        SHIFT_NODE_NAME: name,
        SHIFT_NODE_DIR: home,
        SHIFT_NODE_SLOTS: "2",
        SHIFT_NODE_ISOLATION: "process",
        SHIFT_NODE_MIN_DISK_MB: "500",
        SHIFT_NODE_CHECKPOINT_SECONDS: "1",
        ...over,
      };
      const start = async (more: Record<string, string> = {}) => {
        const running = launch(name, path("../node/src/main.ts"), { ...env, ...more });
        await until(`node ${name}`, () => {
          if (running.child.exitCode !== null) throw new Error(running.log);
          return running.log.includes('"Ready"');
        });
        return running;
      };
      const first = await start({ SHIFT_NODE_TOKEN: token });
      return { child: first.child, home, restart: () => start() };
    },
    async start(steps: object[], over: Partial<Parameters<typeof startJob>[2]> = {}) {
      const { job } = await startJob(hub, org.owner, {
        projectId: org.project.id,
        title: "Fix the rounding",
        task: `Do this.\n\n${script(steps)}`,
        ...over,
      });
      return job;
    },
    job: (id: string) => readJob(hub, org.owner, id),
    events: async (id: string) => {
      const all = [];
      for (let after = 0; ; after = all.at(-1)!.seq) {
        const page = await readJobEvents(hub, org.owner, id, { after, limit: 500 });
        all.push(...page);
        if (page.length < 500) return all;
      }
    },
  };
}
export const script = (steps: object[]) => `\`\`\`steps\n${JSON.stringify(steps)}\n\`\`\``;
export type Factory = Awaited<ReturnType<typeof openFactory>>;
