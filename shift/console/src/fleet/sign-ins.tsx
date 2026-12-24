import type { CodingTool } from "@lictory/shift-contracts/profiles";
import type { Node } from "./fleet.tsx";

/** The accounts a coding agent is signed in with on one machine: a line each, and nothing without one. */
export function SignIns(_: { node: Node; tool: CodingTool }) {
  return null;
}
