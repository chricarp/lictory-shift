import { arch, cpus, freemem, hostname, platform, totalmem } from "node:os";
import { NODE_PROTOCOL, type MachineReport } from "@lictory/shift-contracts/node-protocol";
import type { CodingTool as Harness } from "@lictory/shift-contracts/profiles";
import type { Config } from "./config.ts";
import { programs } from "./engine/harness.ts";
import { preload } from "./engine/upstream.ts";
import { release } from "./release.ts";
import type { RunResult } from "./proc.ts";
import type { SandboxHost } from "./sandbox/sandbox.ts";

/** What jobs can use here: looked up where they will run, so the hub never sends one that cannot start. */
export async function inspect(
  host: SandboxHost,
  [node, ...engine]: [string, ...string[]],
): Promise<Pick<MachineReport, "engineVersion" | "harnesses">> {
  const versionIn = ({ stdout, stderr }: RunResult) =>
    (`${stdout}\n${stderr}`.match(/\d+\.\d+(?:[\w.+-]*\w)?/)?.[0] ?? "unknown").slice(0, 80);
  // As in a job, so an image that does not fit this version ends the start, and an update goes back.
  const changes = `data:text/javascript;base64,${Buffer.from(preload()).toString("base64")}`;
  const started = await host.probe([node, `--import=${changes}`, ...engine, "--version"]);
  if (started.code !== 0)
    throw new Error(
      `The engine does not start. ${started.stderr.match(/^Error: (.*)$/m)?.[1] ?? started.stderr.trim().slice(-300)}`,
    );
  const engineVersion = versionIn(started);
  const harnesses: MachineReport["harnesses"] = [];
  // Shift's image has none. One of the operator's own may.
  const { stdout } = await host.probe([
    "sh",
    "-c",
    'for p in "$@"; do ! command -v "$p" >/dev/null || echo "$p"; done',
    "sh",
    ...Object.values(programs),
  ]);
  const there = new Set(stdout.split("\n"));
  // One after another: each may start a container.
  for (const [id, program] of Object.entries(programs) as [Harness, string][]) {
    if (!there.has(program)) continue;
    const found = await host.probe([program, "--version"]).catch(() => null);
    if (found?.code === 0) harnesses.push({ id, version: versionIn(found) });
  }

  return { engineVersion, harnesses };
}

export function report(
  config: Config,
  found: Pick<MachineReport, "engineVersion" | "harnesses">,
  freeDiskMb: number,
): MachineReport {
  const mb = (bytes: number) => Math.floor(bytes / 2 ** 20);
  return {
    protocol: NODE_PROTOCOL,
    version: release.version,
    hostname: hostname().slice(0, 200),
    os: platform(),
    arch: arch(),
    cpus: Math.max(1, cpus().length),
    memoryMb: mb(totalmem()),
    freeMemoryMb: mb(freemem()),
    freeDiskMb,
    slots: config.SHIFT_NODE_SLOTS,
    isolation: config.SHIFT_NODE_ISOLATION,
    hostsLimited:
      config.SHIFT_NODE_ISOLATION === "container" && config.SHIFT_NODE_EGRESS === "allowlist",
    ...found,
  };
}
