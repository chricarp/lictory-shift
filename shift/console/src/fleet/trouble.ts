import { ago } from "../lib/format.ts";
import type { Node } from "./fleet.tsx";
import { versionState } from "./versions.ts";

/** The service the hub's installer makes. */
export const restartCommand = "sudo systemctl restart lictory-shift-node";

export type Trouble = {
  text: string;
  /** What a person does about it, in the order of the buttons below. */
  todo: string;
  fix: "admit" | "restart" | "update" | null;
  tone: "danger" | "attention";
};
/** What keeps a machine from working though nobody asked for it, the first cause first, and how to end it. */
export function troubles(node: Node, release: string | null, now = Date.now()): Trouble[] {
  const all: Trouble[] = [];
  const said = node.lastError?.message;
  if (!node.online)
    all.push({
      text: `Offline since ${ago(node.lastSeenAt, now)}.${said ? ` It said last: ${said}` : ""}`,
      todo: "Check that it has power and reaches this hub, then restart the service on it.",
      fix: "restart",
      tone: "danger",
    });
  else if (node.refusing)
    all.push({
      text: said ?? "It refuses new jobs.",
      todo: said ? "It takes jobs again by itself once this is solved." : "Its log says why.",
      fix: null,
      tone: "danger",
    });
  if (node.reach === "none")
    all.push({
      text: "It gets no code before an administrator allows it.",
      todo: "",
      fix: "admit",
      tone: "attention",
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
      tone: "attention",
    });
  if (node.online && !node.machine.harnesses.length)
    all.push({
      text: "No coding agent was found on it.",
      todo: "Install one, then restart the service.",
      fix: "restart",
      tone: "danger",
    });
  if (node.online && !node.refusing && said)
    all.push({ text: said, todo: "", fix: null, tone: "attention" });
  return all;
}
