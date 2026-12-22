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
