import type { Sandbox } from "../sandbox/sandbox.ts";

/** Quiet this long, a server that listens is only waiting for visitors. */
const QUIET_MS = 45_000;
/** Less than this share of one processor is what an idle server needs for itself. */
const IDLE_SHARE = 0.05;

/**
 * Runs in the sandbox and looks at what the agent's shells started, also what outlived its shell.
 * The agents and the engine are not under a shell, and services run where this does not see them.
 * A shell often becomes its last command: that one leads a group of its own and, unlike a tool
 * server the agent talks to, has no pipe to read from.
 */
const look = `
const { readdirSync, readFileSync, readlinkSync } = require("node:fs");
const mark = "SHIFT_ATTEMPT=" + process.env.SHIFT_ATTEMPT;
const all = new Map();
const stdin = (pid) => {
  try {
    return readlinkSync("/proc/" + pid + "/fd/0");
  } catch {
    return "";
  }
};
for (const name of readdirSync("/proc")) {
  if (!/^\\d+$/.test(name) || Number(name) === process.pid) continue;
  try {
    if (!readFileSync("/proc/" + name + "/environ", "utf8").split("\\0").includes(mark)) continue;
    const stat = readFileSync("/proc/" + name + "/stat", "utf8");
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    all.set(Number(name), {
      name: stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")),
      parent: Number(rest[1]),
      command: Number(rest[2]) === Number(name) && !/^(pipe|socket):/.test(stdin(name)),
      ticks: Number(rest[11]) + Number(rest[12]),
      dead: rest[0] === "Z",
      engine: readFileSync("/proc/" + name + "/cmdline", "utf8").includes("/shift.mjs"),
    });
  } catch {}
}
const engine = [...all].find(([, p]) => p.engine)?.[0];
const leash = all.get(engine)?.parent;
const started = [...all].filter(([pid, p]) => {
  // Nothing in here started what has no parent: a container's first process, and what entered from outside.
  if (p.dead || !p.parent || pid === engine || pid === leash) return false;
  for (let at = p, n = 0; n < 64; n++) {
    if (/^(ba|da|z|fi|k|a)?sh$/.test(at.name)) return true;
    if (at.parent === engine) return false;
    if (at.command) return true;
    const up = all.get(at.parent);
    if (!up || at.parent === leash) return true;
    at = up;
  }
  return false;
});
const listening = new Set();
for (const file of ["tcp", "tcp6"])
  try {
    for (const line of readFileSync("/proc/net/" + file, "utf8").split("\\n").slice(1)) {
      const part = line.trim().split(/\\s+/);
      if (part[3] === "0A") listening.add("socket:[" + part[9] + "]");
    }
  } catch {}
const serves = started.some(([pid]) => {
  try {
    return readdirSync("/proc/" + pid + "/fd").some((fd) => {
      try {
        return listening.has(readlinkSync("/proc/" + pid + "/fd/" + fd));
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
});
console.log(JSON.stringify({ count: started.length, serves, ticks: started.reduce((n, [, p]) => n + p.ticks, 0) }));
`;
export type Look = { count: number; serves: boolean; ticks: number };

/**
 * Looks at commands an agent left running each time it is called, and says whether to wait for them.
 * `watching`: all they do is report what they see.
 */
export function busy(
  sandbox: Pick<Sandbox, "run" | "engine" | "paths">,
  now = () => performance.now(),
): (watching: boolean) => Promise<boolean> {
  let last: { at: number; ticks: number } | null = null;
  let quietSince: number | null = null;
  return async (watching) => {
    const { code, stdout } = await sandbox
      .run([sandbox.engine[0]!, "-e", look], { cwd: sandbox.paths.root, timeoutMs: 20_000 })
      .catch(() => ({ code: 1, stdout: "" }));
    // Rather a slot held for a while than a test suite cut off.
    if (code !== 0) return true;
    const { count, serves, ticks } = JSON.parse(stdout) as Look;
    if (!count) return false;
    const at = now();
    // The kernel counts in hundredths of a second.
    const share = last ? ((ticks - last.ticks) * 10) / Math.max(1, at - last.at) : 1;
    last = { at, ticks };
    // A test suite ends by itself, however quiet it is meanwhile. A server or a watcher does not.
    if (!(serves || watching) || Math.abs(share) > IDLE_SHARE) {
      quietSince = null;
      return true;
    }
    quietSince ??= at;
    return at - quietSince < QUIET_MS;
  };
}
