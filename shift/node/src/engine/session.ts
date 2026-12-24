import { MAX_SESSION } from "@lictory/shift-contracts/node-protocol";
import type { Sandbox } from "../sandbox/sandbox.ts";

// The conversations of a job's agents, as files: the engine's own record of its threads, and what each
// harness keeps to take a session up again. Settings and keys stay behind: every attempt gets new ones.

/** Below the sandbox's root. Whole folders, or databases, which are copied in one consistent state. */
const folders = [
  "home/.claude/projects",
  "home/.codex/sessions",
  "home/.copilot/session-state",
  "home/.pi/agent/sessions",
  "home/.local/share/opencode/storage",
];
const databases = ["engine/userdata", "home/.local/share/opencode"];

/** Runs in the sandbox. `about` says which agent they belong to. */
const pack = `
const { DatabaseSync } = require("node:sqlite");
const { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const [folders, databases, about] = JSON.parse(process.argv[1]);
const copy = "tmp/shift-kept";
rmSync(copy, { recursive: true, force: true });
mkdirSync(copy + "/engine", { recursive: true });
writeFileSync(copy + "/engine/kept.json", JSON.stringify(about));
for (const folder of databases)
  for (const name of existsSync(folder) ? readdirSync(folder) : []) {
    // The engine holds this one locked as long as it runs, and it is empty.
    if (!/\\.(db|sqlite)$/.test(name) || name === "server-owner.sqlite") continue;
    mkdirSync(copy + "/" + folder, { recursive: true });
    const from = new DatabaseSync(folder + "/" + name, { readOnly: true, timeout: 10000 });
    from.exec("VACUUM INTO '" + copy + "/" + folder + "/" + name + "'");
    from.close();
  }
const { status } = spawnSync(
  "tar",
  ["-cz", "--warning=no-file-changed", "-f", "-", ...folders.filter((f) => existsSync(f)), "-C", copy, "engine", ...(existsSync(copy + "/home") ? ["home"] : [])],
  { stdio: ["ignore", "inherit", "inherit"] },
);
rmSync(copy, { recursive: true, force: true });
// 1: a file grew meanwhile. What was read of it is enough.
process.exit(status > 1 ? status : 0);
`;
const unpack = `
const { readFileSync, rmSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const [folders, databases, about] = JSON.parse(process.argv[1]);
const { status } = spawnSync("tar", ["-xz", "-f", "-"], { stdio: ["inherit", "ignore", "inherit"] });
let kept = null;
try {
  kept = JSON.parse(readFileSync("engine/kept.json", "utf8"));
} catch {}
if (status === 0 && kept && kept.harness === about.harness &&
    (kept.job ?? kept.thread) === about.job && typeof kept.thread === "string" && /^[a-f0-9-]{36}$/.test(kept.thread)) {
  process.stdout.write(kept.thread);
} else {
  for (const path of [...folders, ...databases]) rmSync(path, { recursive: true, force: true });
  process.exit(1);
}
`;

export type About = { harness: string; job: string; thread: string };
const call = (sandbox: Sandbox, script: string, about: About) => [
  sandbox.engine[0]!,
  "-e",
  script,
  JSON.stringify([folders, databases, about]),
];

/** Null: too large to keep. */
export async function packSession(
  sandbox: Sandbox,
  about: About,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  const { code, stdout, stderr } = await sandbox.run(call(sandbox, pack, about), {
    cwd: sandbox.paths.root,
    timeoutMs: 120_000,
    ...(signal && { signal }),
    keepBytes: MAX_SESSION + 1,
    encoding: "latin1",
  });
  if (code !== 0) throw new Error(`Cannot read the agents' sessions: ${stderr.trim().slice(-300)}`);
  return stdout.length > MAX_SESSION ? null : Buffer.from(stdout, "latin1");
}

/** The active thread, or null if this archive does not belong to this job and harness. */
export async function unpackSession(
  sandbox: Sandbox,
  about: About,
  archive: Buffer,
): Promise<string | null> {
  const { code, stdout } = await sandbox.run(call(sandbox, unpack, about), {
    cwd: sandbox.paths.root,
    timeoutMs: 120_000,
    stdin: archive,
  });
  return code === 0 ? stdout.trim() : null;
}
