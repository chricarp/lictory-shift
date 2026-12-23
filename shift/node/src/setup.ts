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

/** Runs in the sandbox. Ends processes that still have setup-only variables. */
const forget = `
const { readdirSync, readFileSync } = require("node:fs");
const held = JSON.parse(readFileSync(0, "utf8"));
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
console.log(ended);
`;

export async function forgetSetupSecrets(
  sandbox: Sandbox,
  environment: AssignedEnvironment,
  signal: AbortSignal,
): Promise<string | null> {
  const secrets = environment.secrets.filter((s) => s.scope === "setup");
  if (!secrets.length) return null;
  const { root } = sandbox.paths;
  const { code, stdout, stderr } = await sandbox.run([sandbox.engine[0]!, "-e", forget], {
    cwd: root,
    stdin: JSON.stringify(secrets.map((s) => s.name + "=" + s.value)),
    timeoutMs: 5 * 60_000,
    signal,
  });
  if (code !== 0)
    throw new Error(`Could not take the setup's secrets away again: ${stderr.trim().slice(-300)}`);
  return Number(stdout)
    ? "Shift ended processes that still had setup secrets. Start services without those secrets."
    : null;
}
