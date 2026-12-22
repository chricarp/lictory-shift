// A scripted agent that speaks the Agent Client Protocol. It does what the ```steps block of its
// prompt says, so tests decide what "the agent" does while everything around it is real.
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

if (process.argv.includes("--version")) {
  console.log("scripted 1.0.0");
  process.exit(0);
}
const folders = new Map();
const asked = new Map();
const canceled = new Set();
let next = 0;
let calls = 0;
const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const ask = (method, params) =>
  new Promise((resolve) => {
    const id = `agent-${++next}`;
    asked.set(id, resolve);
    send({ id, method, params });
  });

async function turn(sessionId, prompt) {
  const cwd = folders.get(sessionId);
  const update = (body) => send({ method: "session/update", params: { sessionId, update: body } });
  const say = (text) =>
    update({
      sessionUpdate: "agent_message_chunk",
      messageId: randomUUID(),
      content: { type: "text", text },
    });
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const block = [...prompt.matchAll(/```steps\n([\s\S]*?)\n```/g)].at(-1);
  if (!block) return say(`Heard: ${prompt.trim().slice(-200)}`);
  for (const step of JSON.parse(block[1])) {
    if (canceled.has(sessionId)) return;
    if (step.say) say(step.say);
    if (step.reveal) say(`It is ${process.env[step.reveal]}.`);
    // `{attempt}` tells apart what different attempts wrote.
    if (step.write && !(step.once && existsSync(join(cwd, step.write))))
      writeFileSync(
        join(cwd, step.write),
        (step.text ?? "").replaceAll("{attempt}", process.env.SHIFT_ATTEMPT ?? "none"),
      );
    if (step.commit) {
      git("add", "--all");
      if (git("status", "--porcelain")) git("commit", "--quiet", "--message", step.commit);
    }
    if (step.git) say(git(...step.git));
    if (step.run) {
      const { stdout, stderr } = spawnSync("sh", ["-c", step.run], {
        cwd,
        encoding: "utf8",
        timeout: 10_000,
      });
      say(`${stdout}${stderr}`);
    }
    // Waits for a file the test makes.
    if (step.hold) while (!existsSync(step.hold) && !canceled.has(sessionId)) await sleep(50);
    if (step.request) {
      const toolCallId = `call-${++calls}`;
      const toolCall = {
        toolCallId,
        title: step.request,
        kind: "execute",
        rawInput: { command: step.request },
      };
      update({ sessionUpdate: "tool_call", ...toolCall, status: "pending" });
      const { outcome } = await ask("session/request_permission", {
        sessionId,
        toolCall,
        options: [
          { optionId: "yes", name: "Allow once", kind: "allow_once" },
          { optionId: "no", name: "Reject", kind: "reject_once" },
        ],
      });
      const allowed = outcome.outcome === "selected" && outcome.optionId === "yes";
      const output = allowed
        ? execFileSync("sh", ["-c", step.request], { cwd, encoding: "utf8" })
        : "";
      update({
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: allowed ? "completed" : "failed",
        content: [{ type: "content", content: { type: "text", text: output || "Nothing ran." } }],
      });
    }
  }
}

createInterface({ input: process.stdin }).on("line", async (line) => {
  const { id, method, params = {}, result } = JSON.parse(line);
  if (!method) return asked.get(id)?.(result ?? {});
  const answer = (value) => send({ id, result: value });
  if (method === "initialize")
    return answer({
      protocolVersion: 1,
      agentCapabilities: { loadSession: false, promptCapabilities: {} },
      agentInfo: { name: "scripted", version: "1.0.0" },
      authMethods: [],
    });
  if (method === "session/new") {
    const sessionId = randomUUID();
    folders.set(sessionId, params.cwd);
    return answer({ sessionId });
  }
  if (method === "session/cancel") {
    canceled.add(params.sessionId);
    return;
  }
  if (method === "session/prompt") {
    canceled.delete(params.sessionId);
    const text = params.prompt.map((p) => (p.type === "text" ? p.text : "")).join("\n");
    try {
      await turn(params.sessionId, text);
    } catch (error) {
      return send({ id, error: { code: -32000, message: error.message } });
    }
    return answer({ stopReason: canceled.has(params.sessionId) ? "cancelled" : "end_turn" });
  }
  if (id !== undefined) send({ id, error: { code: -32601, message: `Unknown method ${method}` } });
});
