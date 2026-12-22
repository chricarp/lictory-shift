// Runs inside the sandbox as the parent of the engine. Its standard input is held by the supervisor:
// when that ends, for whatever reason, everything of the attempt ends with it.
import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const marker = `SHIFT_ATTEMPT=${process.env.SHIFT_ATTEMPT}`;
const container = process.env.SHIFT_CONTAINER === "1";
const say = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
let engine = null;

/** Processes of this attempt other than this one, also those that left the engine's process group. */
function others() {
  let entries;
  try {
    entries = readdirSync("/proc");
  } catch {
    return [];
  }
  return entries.filter((pid) => {
    if (!/^\d+$/.test(pid) || pid === "1" || Number(pid) === process.pid) return false;
    // A container holds nothing but the attempt.
    if (container) return true;
    try {
      return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(marker);
    } catch {
      return false;
    }
  });
}
function killAll() {
  if (engine?.pid)
    try {
      process.kill(-engine.pid, "SIGKILL");
    } catch {}
  // Again until none is left: a process may fork between the look and the kill.
  for (let round = 0; round < 20; round++) {
    let alive = 0;
    for (const pid of others())
      try {
        process.kill(Number(pid), "SIGKILL");
        alive++;
      } catch {}
    if (!alive) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}
const end = () => {
  killAll();
  process.exit(0);
};

createInterface({ input: process.stdin })
  .on("line", (line) => {
    const order = JSON.parse(line);
    if (order.start) {
      const { argv, env, cwd } = order.start;
      const child = spawn(argv[0], argv.slice(1), {
        cwd,
        env,
        detached: true,
        stdio: ["ignore", 2, 2],
      });
      engine = child;
      child.once("error", (error) =>
        say({ exit: { code: null, signal: null, error: error.message } }),
      );
      child.once("exit", (code, signal) => {
        if (engine === child) say({ exit: { code, signal } });
      });
    } else if (order.stop) {
      const child = engine;
      engine = null;
      if (child?.pid)
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      killAll();
      say({ stopped: true });
    }
  })
  .on("close", end);
process.stdin.on("error", end);
process.stdout.on("error", end);
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, end);
say({ ready: true });
