import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Writable } from "node:stream";
import { compareVersions } from "@lictory/shift-contracts/agent-versions";
import { signInOpen } from "@lictory/shift-contracts/sign-ins";
import type { Config } from "./config.ts";
import { HubClient } from "./hub.ts";
import { reason, secrets } from "./log.ts";
import type { AgentId } from "./sandbox/agent-volumes.ts";
import { containerHost } from "./sandbox/container.ts";
import { processHost } from "./sandbox/process.ts";
import { SignIns } from "./sign-ins.ts";
import { State } from "./state.ts";

/** What the node beside this has installed, the newest first. */
async function installed(config: Config): Promise<AgentId[]> {
  const names = await readFile(join(config.SHIFT_NODE_DIR, "agents.json"), "utf8").then(
    (text) => JSON.parse(text) as string[],
    (): string[] => [],
  );
  return names
    .map((name) => name.split("@"))
    .map(([id, version]) => ({ id, version }) as AgentId)
    .toSorted((a, b) => compareVersions(b.version, a.version));
}

/** `sign-in <plan>`: the same as the console's dialog, in this terminal. The running node finds the login. */
export async function signInHere(config: Config, wanted: string): Promise<number> {
  const say = (text: string) => void process.stderr.write(`${text}\n`);
  const state = new State(config.SHIFT_NODE_DIR);
  const identity = await state.identity();
  if (!identity) return (say("This machine has not joined."), 1);
  secrets.add(identity.credential);
  const { plans } = await new HubClient(identity.url, identity.credential).plans();
  const plan = plans.find(
    (p) => p.id === wanted || p.name.toLowerCase() === wanted.trim().toLowerCase(),
  );
  if (!plan) {
    say(
      wanted ? `There is no plan "${wanted}".` : "Name a plan: lictory-shift-node sign-in <plan>",
    );
    say(plans.length ? plans.map((p) => `  ${p.name}`).join("\n") : "Connect one in Shift first.");
    return 64;
  }
  const { stdin, stdout } = process;
  if (!stdin.isTTY) return (say("Run this in a terminal."), 64);
  const { nodeId } = identity;
  const agents = await installed(config);
  const signIns = new SignIns({
    dir: state.signIns,
    config,
    host:
      config.SHIFT_NODE_ISOLATION === "container"
        ? containerHost({ config, nodeId })
        : processHost({ dir: state.attempts, nodeId, engine: config.SHIFT_ENGINE }),
    agent: (tool) => agents.find((a) => a.id === tool) ?? null,
  });
  const over = new AbortController();
  for (const signal of ["SIGTERM", "SIGHUP"] as const)
    process.once(signal, () => over.abort(new Error("Stopped.")));
  stdin.setRawMode(true);
  try {
    const { account, problem } = await signIns.terminal(
      signInOpen.parse({ connectionId: plan.id, tool: plan.tool }),
      { typed: stdin, out: new Writable({ write: (chunk, _, done) => stdout.write(chunk, done) }) },
      over.signal,
    );
    say(problem ?? `Signed in as ${account}.`);
    return problem ? 1 : 0;
  } catch (error) {
    say(reason(error));
    return 1;
  } finally {
    stdin.setRawMode(false);
  }
}
