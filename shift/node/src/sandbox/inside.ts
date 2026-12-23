// Runs inside the sandbox as the parent of the engine. Its standard input is held by the supervisor:
// when that ends, for whatever reason, everything of the attempt ends with it. `leash.ts` puts `mux.ts`
// in front of this file and passes both as one argument.
import { spawn, type ChildProcess } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { pipeline } from "node:stream";
import { Mux } from "./mux.ts";

const marker = `SHIFT_ATTEMPT=${process.env.SHIFT_ATTEMPT}`;
const container = process.env.SHIFT_CONTAINER === "1";
let engine: ChildProcess | null = null;
const mux = new Mux(process.stdin, process.stdout, "sandbox");

/** Processes of this attempt other than this one, also those that left the engine's process group. */
function others(): number[] {
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return [];
  }
  return entries.map(Number).filter((pid) => {
    if (!(pid > 1) || pid === process.pid) return false;
    // A container holds nothing but the attempt.
    if (container) return true;
    try {
      return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(marker);
    } catch {
      return false;
    }
  });
}
function kill(pid: number): boolean {
  try {
    return process.kill(pid, "SIGKILL");
  } catch {
    return false;
  }
}
/** How many there were. */
function killAll(): number {
  if (engine?.pid) kill(-engine.pid);
  const ended = new Set<number>();
  // Again until none is left: a process may fork between the look and the kill.
  for (let round = 0; round < 20; round++) {
    const killed = others().filter(kill);
    if (!killed.length) break;
    for (const pid of killed) ended.add(pid);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  return ended.size;
}
const end = () => {
  killAll();
  process.exit(0);
};

mux.onControl = (order) => {
  if (order.start) {
    const { argv, env, cwd } = order.start as {
      argv: string[];
      env: Record<string, string>;
      cwd: string;
    };
    // Only the container parent inherits an image environment. Process jobs receive an explicit one.
    // The attempt stays in it: what an agent leaves running is known by that.
    if (container) {
      const image = { ...process.env };
      delete image.SHIFT_CONTAINER;
      delete image.SHIFT_PROXY_PORT;
      for (const [name, value] of Object.entries(image))
        if (value !== undefined && !(name in env)) env[name] = value;
    }
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", 2, 2],
    });
    engine = child;
    child.once("error", (error) =>
      mux.control({ exit: { code: null, signal: null, error: error.message } }),
    );
    child.once("exit", (code, signal) => {
      if (engine === child) mux.control({ exit: { code, signal } });
    });
  } else if (order.stop) {
    if (engine?.pid) kill(-engine.pid);
    engine = null;
    mux.control({ stopped: killAll() });
  }
};
mux.onBroken = end;
// The supervisor reaches a port in here.
mux.onStream = (to, stream) => {
  pipeline(
    stream,
    connect({ host: "127.0.0.1", port: Number(to), allowHalfOpen: true }),
    stream,
    () => {},
  );
};
process.stdin.on("end", end).on("close", end).on("error", end);
process.stdout.on("error", end);
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, end);

const proxy = Number(process.env.SHIFT_PROXY_PORT ?? 0);
if (proxy)
  // The one way out: every connection to it goes to the supervisor, which decides.
  createServer({ allowHalfOpen: true }, (socket) => {
    pipeline(socket, mux.open("proxy"), socket, () => {});
  }).listen(proxy, "127.0.0.1", () => mux.control({ ready: true }));
else mux.control({ ready: true });
