import { arch, cpus, freemem, hostname, platform, totalmem } from "node:os";
import { NODE_PROTOCOL, type MachineReport } from "@lictory/shift-contracts/node-protocol";
import type { Harness } from "@lictory/shift-contracts/profiles";
import type { Config } from "./config.ts";
import { programs } from "./engine/harness.ts";
import { release } from "./release.ts";
import type { SandboxHost } from "./sandbox/sandbox.ts";

/** What jobs can use here: looked up where they will run, so the hub never sends one that cannot start. */
export async function inspect(
  host: SandboxHost,
  engine: string[],
): Promise<Pick<MachineReport, "engineVersion" | "harnesses">> {
  const version = async (argv: string[]) => {
    const result = await host.probe(argv).catch(() => null);
    if (!result || result.code !== 0) return null;
    const text = `${result.stdout}\n${result.stderr}`;
    return (text.match(/\d+\.\d+(?:[\w.+-]*\w)?/)?.[0] ?? "unknown").slice(0, 80);
  };
  const engineVersion = await version([...engine, "--version"]);
  if (!engineVersion) throw new Error("The engine does not start.");
  const harnesses: MachineReport["harnesses"] = [];
  // One after another: each may start a container.
  for (const [id, program] of Object.entries(programs) as [Harness, string | null][]) {
    const found = program === null ? engineVersion : await version([program, "--version"]);
    if (found) harnesses.push({ id, version: found });
  }
  harnesses.push({ id: "acp", version: null });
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
