import { z } from "zod";
import { codingTool, type CodingTool } from "./profiles.ts";

// Coding agents come from their vendors' npm packages and move on their own, without a release of Shift.

export const agentPackages: Record<CodingTool, { name: string; program: string }> = {
  claude: { name: "@anthropic-ai/claude-code", program: "claude" },
  codex: { name: "@openai/codex", program: "codex" },
  copilot: { name: "@github/copilot", program: "copilot" },
  opencode: { name: "@opencode/cli", program: "opencode" },
  pi: { name: "@earendil-works/pi-coding-agent", program: "pi" },
};
export const NPM_REGISTRY = "https://registry.npmjs.org";

/** One that is meant for everybody. It becomes part of names and of a command line. */
export const agentVersion = z
  .string()
  .max(40)
  .regex(/^\d+\.\d+\.\d+$/, "Use a version such as 1.2.3.");
/** Below, above or at zero, as a sort wants it. */
export function compareVersions(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  return x![0]! - y![0]! || x![1]! - y![1]! || x![2]! - y![2]!;
}

const integrity = z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/);
/** What a machine needs to install exactly what the hub chose. */
export const agentRelease = z.object({
  version: agentVersion,
  integrity,
  publishedAt: z.iso.datetime(),
  /** The vendor's programs for each kind of processor, which are packages of their own. */
  parts: z.array(z.object({ name: z.string().max(214), integrity })).max(20),
});
export type AgentRelease = z.infer<typeof agentRelease>;

/** `held`: somebody went back to it. The next update they take ends that. */
export const agentModes = ["automatic", "held", "fixed", "off"] as const;
export type AgentMode = (typeof agentModes)[number];

/** What a machine has. Absent in its report: it cannot install any. */
export const agentCopy = z.object({
  id: codingTool,
  version: agentVersion,
  state: z.enum(["ready", "installing", "failed"]),
  error: z.string().max(1000).optional(),
  /** Its download failed, which says nothing about the version. The machine tries again. */
  unreached: z.boolean().optional(),
});
export type AgentCopy = z.infer<typeof agentCopy>;

/** What a machine is to have, the most urgent first. What is not on the list goes once no job uses it. */
export const agentOrder = z.object({
  registry: z.url(),
  versions: z.array(agentRelease.extend({ id: codingTool })).max(20),
});
export type AgentOrder = z.infer<typeof agentOrder>;

export const agentStep = z.discriminatedUnion("step", [
  /** The vendor's newest now, without waiting until it is due. One machine of each pool still goes first. */
  z.object({ step: z.literal("update") }),
  z.object({ step: z.literal("back") }),
  z.object({ step: z.literal("automatic") }),
  z.object({ step: z.literal("fix"), version: agentVersion }),
  z.object({ step: z.literal("off") }),
]);
export type AgentStep = z.infer<typeof agentStep>;
