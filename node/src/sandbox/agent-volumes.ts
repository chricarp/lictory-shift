import { agentPackages, type AgentRelease } from "@lictory/shift-contracts/agent-versions";
import type { CodingTool } from "@lictory/shift-contracts/profiles";
import { ownAuthorities } from "../authorities.ts";
import { networkEnvironment } from "../environment.ts";
import type { RunOptions, RunResult } from "../proc.ts";
import { AGENTS, TOOLS } from "./own-image.ts";

export type AgentId = { id: CodingTool; version: string };
export const nameOf = ({ id, version }: AgentId) => `${id}@${version}`;
/** The version is to blame. Whatever else fails is this machine's or the network's. */
export class Broken extends Error {}

/** The versions of coding agents that a machine keeps beside its image. */
export type AgentStore = {
  list(): Promise<string[]>;
  /** Leaves nothing behind when it fails. */
  install(wanted: AgentId & AgentRelease, registry: string, npmrc: string): Promise<void>;
  /** False: a job still uses it. */
  remove(name: string): Promise<boolean>;
};

const OTHER = 3;
/**
 * Runs before anything of the package does: npm writes down what it would install, that is compared with
 * what the hub chose, and only exactly that is downloaded.
 */
const download = `
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const { name, version, before, want, npmrc, ca } = JSON.parse(readFileSync(0, "utf8"));
for (const old of readdirSync(".")) rmSync(old, { recursive: true, force: true });
writeFileSync("/tmp/npmrc", npmrc, { mode: 0o600 });
if (ca) writeFileSync("/tmp/ca.pem", ca);
const dependencies = { [name]: version };
const env = { ...process.env, HOME: "/tmp", npm_config_userconfig: "/tmp/npmrc", npm_config_cache: process.cwd() + "/.npm", npm_config_update_notifier: "false", ...(ca && { NODE_EXTRA_CA_CERTS: "/tmp/ca.pem" }) };
const unreached = (registry, why) => {
  console.error("This machine does not reach " + registry + ": " + why + ". Open the way there, or name another npm registry under Machines, Agents. It tries again by itself.");
  process.exit(1);
};
const npm = (minutes, ...args) => {
  const { status, stderr, error } = spawnSync("npm", [...args, "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"], { env, stdio: ["ignore", "ignore", "pipe"], encoding: "utf8", timeout: minutes * 60_000 });
  if (status === 0) return;
  // A firewall that drops everything says nothing, and npm would wait for it three times.
  if (error?.code === "ETIMEDOUT") unreached([...npmrc.matchAll(/^registry *= *(.*)$/gm)].at(-1)[1], "no answer in " + minutes + " minutes");
  const away = /request to (https?:[/][/][^/ ]+)\\S* failed, reason: (.+)/.exec(stderr);
  if (away) unreached(away[1], away[2]);
  // A damaged archive may fail to unpack before its checksum is known.
  if (!/EINTEGRITY|Z_DATA_ERROR/.test(stderr)) {
    // Its first lines say what is wrong, the others where npm keeps its log.
    const lines = stderr.split("\\n").map((line) => line.replace(/^npm (error|ERR!) ?/, "").trim());
    console.error(lines.filter((line) => line && !/^(code|errno|syscall|\\d+$|at |A complete log)/.test(line)).slice(0, 3).join("\\n"));
    process.exit(1);
  }
  console.error("What the registry sent for " + version + " is not what its checksum says.");
  process.exit(${OTHER});
};
const resolve = () => {
  writeFileSync("package.json", JSON.stringify({ private: true, dependencies }));
  npm(3, "install", "--package-lock-only", "--before=" + before);
  const { packages } = JSON.parse(readFileSync("package-lock.json", "utf8"));
  for (const part of want)
    if (packages["node_modules/" + part.name]?.integrity !== part.integrity) {
      console.error("The registry has another " + part.name + " for " + version + " than the one the hub chose.");
      process.exit(${OTHER});
    }
  return packages;
};
const packages = resolve();
// The program itself is often in an optional package for this platform. npm says nothing when it cannot get one of
// those, unless it is asked for by name.
const here = (list, own) => !list || list.includes(own);
const options = Object.entries(packages["node_modules/" + name].optionalDependencies ?? {}).filter(([part]) => {
  const { os, cpu, libc } = packages["node_modules/" + part] ?? { os: [] };
  return want.some((w) => w.name === part) && here(os, "linux") && here(cpu, process.arch) && here(libc, "glibc");
});
if (options.length) {
  Object.assign(dependencies, Object.fromEntries(options));
  resolve();
}
npm(14, "ci");
rmSync(".npm", { recursive: true, force: true });
`;
/** The package's own scripts, without a network, and one name to start it by. */
const finish = `
import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const [name, program] = process.argv.slice(1);
const env = { ...process.env, HOME: "/tmp", npm_config_cache: "/tmp/.npm", npm_config_update_notifier: "false" };
const { status } = spawnSync("npm", ["rebuild", "--foreground-scripts", "--loglevel=error"], { env, stdio: ["ignore", 2, 2] });
if (status !== 0) process.exit(1);
const { bin } = JSON.parse(readFileSync("node_modules/" + name + "/package.json", "utf8"));
const file = realpathSync("node_modules/" + name + "/" + (typeof bin === "string" ? bin : bin[program]));
rmSync("bin", { recursive: true, force: true });
mkdirSync("bin");
const first = readFileSync(file).subarray(0, 100).toString("latin1").split("\\n")[0];
// Whatever Node a project's image has, it starts with the one it was tried with.
if (/^#!.*\\bnode\\b/.test(first)) writeFileSync("bin/" + program, "#!/bin/sh\\nexec ${TOOLS}/bin/node " + file + ' "$@"\\n', { mode: 0o755 });
else { chmodSync(file, 0o755); symlinkSync(file, "bin/" + program); }
`;

/** A dependency published right with its agent counts, and nothing that came later. */
const WITHIN_MS = 3600_000;
const said = ({ stderr, stdout, code }: RunResult) =>
  (stderr.trim() || stdout.trim() || `It ended with ${code} and said nothing.`)
    .split("\n")
    .slice(-6)
    .join("\n")
    .slice(-600);

/** One volume for each version, so a job keeps what it began with whatever is installed meanwhile. */
export function agentVolumes(input: {
  /** This machine's own, also after the sandboxes with its label were swept away. */
  label: string;
  nodeId: string;
  /** The runtime, with the limits of a job. `args` go before the image. */
  confined(args: string[], argv: string[], options: RunOptions): Promise<RunResult>;
  run(args: string[], minutes: number): Promise<RunResult>;
  call(args: string[]): Promise<string>;
}): AgentStore & { mounts(agents: readonly AgentId[]): Promise<string[]> } {
  const { label, nodeId, confined, run, call } = input;
  const prefix = `lictory-shift-agent-${nodeId}-`;
  const volumeOf = (name: string) => prefix + name.replace("@", "-");
  const mount = (id: CodingTool, volume: string, readonly: boolean) =>
    `--mount=type=volume,src=${volume},dst=${AGENTS}/${id}${readonly ? ",readonly" : ""}`;

  return {
    list: async () =>
      (await call(["volume", "ls", `--filter=label=${label}`, "--format={{.Name}}"]))
        .split("\n")
        .filter((volume) => volume.startsWith(prefix))
        .map((volume) => volume.slice(prefix.length).replace("-", "@")),
    async install(wanted, registry, npmrc) {
      const { id } = wanted;
      const { name, program } = agentPackages[id];
      const volume = volumeOf(nameOf(wanted));
      await run(["volume", "rm", "--force", volume], 1);
      await call(["volume", "create", `--label=${label}`, volume]);
      const step = async (script: string, args: string[], options: string[], stdin = "") => {
        const env = networkEnvironment();
        const result = await confined(
          [
            "--interactive",
            `--workdir=${AGENTS}/${id}`,
            mount(id, volume, false),
            ...options,
            ...Object.keys(env).map((k) => `--env=${k}`),
          ],
          ["node", "--input-type=module", "-e", script, ...args],
          { env, stdin, timeoutMs: 15 * 60_000 },
        );
        // Docker's own failures, and what is only this machine's.
        if ([125, 126, 127].includes(result.code) || /ENOSPC|no space left/i.test(result.stderr))
          throw new Error(said(result));
        return result;
      };
      try {
        const got = await step(
          download,
          [],
          [],
          JSON.stringify({
            name,
            version: wanted.version,
            before: new Date(Date.parse(wanted.publishedAt) + WITHIN_MS).toISOString(),
            want: [{ name, integrity: wanted.integrity }, ...wanted.parts],
            // The machine's own settings come last, and win. The node itself tries again later.
            npmrc: `registry=${registry}\nfetch-retry-mintimeout=1000\nfetch-retry-maxtimeout=5000\n${npmrc}\n`,
            ca: ownAuthorities(),
          }),
        );
        if (got.code === OTHER) throw new Broken(said(got));
        if (got.code !== 0) throw new Error(said(got));
        const made = await step(finish, [name, program], ["--network=none"]);
        if (made.code !== 0) throw new Broken(`It does not install. ${said(made)}`);
        const starts = await confined(
          // A home to write to, as in a job.
          ["--network=none", "--volume=/shift", mount(id, volume, true)],
          [program, "--version"],
          { timeoutMs: 60_000 },
        );
        if ([125, 137].includes(starts.code)) throw new Error(said(starts));
        if (starts.code !== 0) throw new Broken(`It does not start. ${said(starts)}`);
      } catch (error) {
        await run(["volume", "rm", "--force", volume], 1).catch(() => {});
        throw error;
      }
    },
    async remove(name) {
      const gone = await run(["volume", "rm", "--force", volumeOf(name)], 2);
      return gone.code === 0;
    },
    async mounts(agents) {
      if (!agents.length) return [];
      const volumes = agents.map((a) => volumeOf(nameOf(a)));
      // Docker would make an empty one in place of one that somebody removed.
      const there = await run(["volume", "inspect", ...volumes], 1);
      if (there.code !== 0)
        throw new Error("A coding agent is gone from this machine. It is installed again.");
      return agents.map((a, i) => mount(a.id, volumes[i]!, true));
    },
  };
}
