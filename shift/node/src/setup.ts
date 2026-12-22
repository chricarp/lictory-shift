import { projectEnvironment, serviceKinds } from "@lictory/shift-contracts/environment";
import type { AssignedEnvironment } from "@lictory/shift-contracts/environment";
import type { Sandbox, Service } from "./sandbox/sandbox.ts";

/** Where a repository describes the container people work on it in. */
export const DEV_CONTAINER = [".devcontainer/devcontainer.json", ".devcontainer.json"];

/** JSON as editors write it, with comments and a comma after the last entry. */
const plainJson = (text: string) =>
  text.replace(
    /("(?:[^"\\\n]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\/|,(?=(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*[}\]])/g,
    (_, string?: string) => string ?? "",
  );

/** The image a dev container names. Null: it is built from a file or made of several, or names none we can use. */
export function devContainerImage(text: string): string | null {
  try {
    const { image } = JSON.parse(plainJson(text)) as { image?: unknown };
    return projectEnvironment.shape.image.safeParse(image).data ?? null;
  } catch {
    return null;
  }
}

export const servicesOf = (environment: AssignedEnvironment): Service[] =>
  environment.services.map((s) => {
    const usual = s.kind === "image" ? null : serviceKinds[s.kind];
    return {
      label: usual?.label ?? s.image!,
      image: s.image ?? usual!.image,
      port: s.port ?? usual!.port,
      environment: { ...usual?.environment, ...s.environment },
    };
  });

/** Runs in the sandbox. Ends what still holds the secrets, and takes them out of the files it finds. */
const forget = `
const { lstatSync, readdirSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { roots, secrets } = JSON.parse(readFileSync(0, "utf8"));
const held = secrets.map((s) => s.name + "=" + s.value);
const values = secrets.map((s) => Buffer.from(s.value));
let ended = 0;
for (let round = 0; round < 20; round++) {
  let found = 0;
  for (const pid of readdirSync("/proc")) {
    if (!/^\\d+$/.test(pid) || Number(pid) === process.pid) continue;
    try {
      const has = readFileSync("/proc/" + pid + "/environ", "utf8").split("\\0");
      if (!held.some((h) => has.includes(h))) continue;
      process.kill(Number(pid), "SIGKILL");
      found++;
    } catch {}
  }
  if (!found) break;
  ended = Math.max(ended, found);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
}
// Downloaded packages and git's own objects are many, and no place for a token.
const skipped = new Set(["node_modules", "objects", "_cacache", "site-packages"]);
const cleaned = [];
const walk = (folder) => {
  let entries = [];
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {}
  for (const entry of entries) {
    const path = join(folder, entry.name);
    if (entry.isDirectory() && !skipped.has(entry.name)) walk(path);
    if (!entry.isFile()) continue;
    try {
      if (lstatSync(path).size > 1024 * 1024) continue;
      const bytes = readFileSync(path);
      if (!values.some((v) => bytes.includes(v))) continue;
      let text = bytes.toString("latin1");
      for (const v of values) text = text.replaceAll(v.toString("latin1"), "removed-by-shift");
      writeFileSync(path, text, "latin1");
      cleaned.push(path);
    } catch {}
  }
};
roots.forEach(walk);
console.log(JSON.stringify({ ended, cleaned: cleaned.slice(0, 20) }));
`;

/** After the setup command: the agent must not find what was meant for that alone. Says what it did, for the log. */
export async function forgetSetupSecrets(
  sandbox: Sandbox,
  environment: AssignedEnvironment,
  signal: AbortSignal,
): Promise<string | null> {
  const secrets = environment.secrets.filter((s) => s.scope === "setup");
  if (!secrets.length) return null;
  const { home, workspace, root } = sandbox.paths;
  const { code, stdout, stderr } = await sandbox.run([sandbox.engine[0]!, "-e", forget], {
    cwd: root,
    stdin: JSON.stringify({ roots: [home, workspace], secrets }),
    timeoutMs: 5 * 60_000,
    signal,
  });
  if (code !== 0)
    throw new Error(`Could not take the setup's secrets away again: ${stderr.trim().slice(-300)}`);
  const { ended, cleaned } = JSON.parse(stdout) as { ended: number; cleaned: string[] };
  const said = [
    ended &&
      `${ended === 1 ? "A process" : `${ended} processes`} the setup command left running held its secrets and ended with it. Start what the agent needs without them, or give the agent these secrets, too.`,
    cleaned.length &&
      `The setup's secrets were taken out of ${cleaned.map((f) => f.replace(`${home}/`, "~/").replace(`${workspace}/`, "")).join(", ")}.`,
  ].filter(Boolean);
  return said.length ? said.join(" ") : null;
}
