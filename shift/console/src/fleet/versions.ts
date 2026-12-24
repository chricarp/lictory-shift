import { compareVersions } from "@lictory/shift-contracts/agent-versions";
import type { AgentVersionsView } from "@lictory/shift-contracts/api";
import type { CodingTool } from "@lictory/shift-contracts/profiles";
import type { Node } from "./fleet.tsx";

/** Where a node is on its way to the hub's version. Null: it runs that one, or this hub has none to give. */
export type VersionState = "updating" | "failed" | "pending" | "outdated" | null;
export function versionState({ machine }: Pick<Node, "machine">, hub: string | null): VersionState {
  if (!hub || machine.version === hub) return null;
  if (machine.updating) return "updating";
  if (machine.updateFailed === hub) return "failed";
  return machine.updates ? "pending" : "outdated";
}

const installer = (hub: string) => `curl -fsSL ${hub.replace(/\/+$/, "")}/install.sh | sudo sh`;
/** What the hub's installer documents in its first lines. */
export const joinCommand = (hub: string, token: string) => `${installer(hub)} -s -- ${token}`;
/** On a machine that is a node already it needs no token: it updates or repairs that node. */
export const repairCommand = installer;

/** A newer version than the organization wants, which somebody can take now. */
export const due = ({ mode, version, newest }: AgentVersionsView): string | null =>
  mode !== "off" && newest && (!version || compareVersions(newest, version) > 0) ? newest : null;

const counted = ["current", "installing", "waiting", "failed"];
/** How many of the machines that install it have the version the organization wants. */
export function rollout(machines: readonly Node[], tool: CodingTool, version: string | null) {
  const all = machines
    .flatMap((n) => n.agents)
    .filter((a) => a.id === tool && counted.includes(a.state));
  return { have: all.filter((a) => a.version === version).length, of: all.length };
}

/** Which machine tries a version while others wait for it. */
export function goesFirst(machines: readonly Node[], tool: CodingTool): string | null {
  const names = new Set(
    machines
      .flatMap((n) => n.agents)
      .filter((a) => a.id === tool && a.state === "waiting" && a.first)
      .map((a) => a.first!),
  );
  return names.size > 1 ? `${names.size} machines` : ([...names][0] ?? null);
}
