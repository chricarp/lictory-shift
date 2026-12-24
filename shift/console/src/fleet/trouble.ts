import { since } from "../lib/format.ts";
import { codingToolLabel } from "../lib/labels.ts";
import type { Node } from "./fleet.tsx";
import { versionState } from "./versions.ts";

/** The service the hub's installer makes. */
export const restartCommand = "sudo systemctl restart lictory-shift-node";

export type Trouble = {
  text: string;
  /** What a person does about it, in the order of the buttons below. */
  todo: string;
  fix: "restart" | "update" | null;
  tone: "danger" | "neutral";
};
/**
 * What keeps a machine from working though nobody asked for it, the first cause first, and how to
 * end it. One that a person took out of service may be off.
 */
export function troubles(node: Node, release: string | null): Trouble[] {
  const all: Trouble[] = [];
  const said = node.lastError?.message;
  if (!node.online && node.state === "active")
    all.push({
      text: `Offline, last seen ${since(node.lastSeenAt)}.${said ? ` It said last: ${said}` : ""}`,
      todo: "Check that it has power and reaches this hub, then restart the service on it.",
      fix: "restart",
      tone: "danger",
    });
  else if (node.online && node.refusing && !node.machine.updating)
    all.push({
      text: said ?? "It refuses new jobs.",
      todo: said ? "It takes jobs again by itself once this is solved." : "Its log says why.",
      fix: null,
      tone: "danger",
    });
  const version = versionState(node, release);
  if (version === "failed")
    all.push({
      text: `Version ${release} did not start here, so ${node.machine.version} runs again.`,
      todo: "The other machines of the pool wait. Update this one by hand, or quarantine or remove it.",
      fix: "update",
      tone: "danger",
    });
  else if (version === "outdated")
    all.push({
      text: `It runs ${node.machine.version} and does not update by itself.`,
      todo: "",
      fix: "update",
      tone: "neutral",
    });
  for (const { id, state, version, next, error } of node.agents)
    if (state === "failed")
      all.push({
        text: `${codingToolLabel[id]} ${next ?? version} failed here. ${error ?? ""}`
          .trim()
          .replace(/([^.])$/, "$1."),
        todo: version && version !== next ? `${version} goes on.` : "",
        fix: null,
        tone: "danger",
      });
  if (node.online && node.agents.every((a) => a.state === "none" || a.state === "off"))
    all.push({
      text: "It has no coding agent.",
      todo: "Its versions are under Agents.",
      fix: null,
      tone: "danger",
    });
  if (node.online && !node.refusing && said)
    all.push({ text: said, todo: "", fix: null, tone: "neutral" });
  return all;
}
