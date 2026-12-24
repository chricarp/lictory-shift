// A scripted agent that speaks the Agent Client Protocol. It does what the ```steps block of its
// prompt says, so tests decide what "the agent" does while everything around it is real.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

if (process.argv.includes("--version")) {
  console.log("scripted 1.0.0");
  process.exit(0);
}
const folders = new Map();
/** The engine's own tools, by session. */
const servers = new Map();
/** As Copilot it remembers its sessions, in the folder the real one has for them. */
const memory = process.argv.includes("--acp")
  ? join(process.env.HOME, ".copilot/session-state")
  : null;
const said = (sessionId) => join(memory, `${sessionId}.json`);
const heard = (sessionId) =>
  memory && existsSync(said(sessionId)) ? JSON.parse(readFileSync(said(sessionId), "utf8")) : [];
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

/** One call to an MCP server the engine gives this agent: a program to start, or an address. */
async function mcp(sessionId, method, params, name = "t3-code") {
  const server = servers.get(sessionId)?.find((s) => s.name === name);
  if (!server) throw new Error(`The engine offers no tools of ${name}.`);
  if (server.url) {
    const answer = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...Object.fromEntries(server.headers.map((h) => [h.name, h.value])),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return answer.json();
  }
  const child = spawn(server.command, server.args, {
    env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const put = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  put({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "scripted", version: "1.0.0" },
    },
  });
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      const message = JSON.parse(line);
      if (message.id === 1) {
        put({ method: "notifications/initialized" });
        put({ id: 2, method, params });
      } else if (message.id === 2) return message;
    }
    throw new Error("The engine's tools went away.");
  } finally {
    child.kill();
  }
}
const listTools = async (sessionId) =>
  (await mcp(sessionId, "tools/list", {})).result.tools.map((t) => t.name);
async function callTool(sessionId, name, args) {
  const { result, error } = await mcp(sessionId, "tools/call", { name, arguments: args });
  return error ? `refused, ${error.message}` : result.content.map((c) => c.text).join("\n");
}

/** One call to the model through the gateway. Gives up over it after a few tries, as harnesses do. */
async function think() {
  const { COPILOT_PROVIDER_BASE_URL: base, COPILOT_PROVIDER_API_KEY: key } = process.env;
  for (let tries = 1; ; tries++) {
    const answer = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: process.env.COPILOT_MODEL, messages: [] }),
    }).catch((error) => ({ ok: false, status: 0, text: () => error.message }));
    const text = await answer.text();
    if (answer.ok) return JSON.parse(text).choices[0].message.content;
    if (tries === 3 || answer.status === 402) throw new Error(`${answer.status} ${text}`);
    await sleep(200);
  }
}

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
  const steps = (text) => [...text.matchAll(/```steps\n([\s\S]*?)\n```/g)].at(-1);
  // Told only to go on, or what is still wrong, it does again what it remembers.
  const block =
    steps(prompt) ??
    (/continue\.(\s|<|$)|fix the failures/i.test(prompt)
      ? steps(heard(sessionId).join("\n"))
      : null);
  if (!block) return say(`Heard: ${prompt.trim().slice(-200)}`);
  for (const step of JSON.parse(block[1])) {
    if (canceled.has(sessionId)) return;
    if (step.say) say(step.say);
    if (step.recall) say(`Prompts so far: ${heard(sessionId).length}`);
    if (step.model) say(await think());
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
    // `{ call: "delegate_task", with: {…} }` uses a tool the engine gives its agents.
    if (step.call) say(`${step.call}: ${await callTool(sessionId, step.call, step.with ?? {})}`);
    // `{ use: "lictory", tool: "get_item", with: {…} }` uses one of a server the project brings.
    if (step.use) {
      const params = { name: step.tool, arguments: step.with ?? {} };
      say(`${step.tool}: ${JSON.stringify(await mcp(sessionId, "tools/call", params, step.use))}`);
    }
    if (step.tools) say(`Tools: ${(await listTools(sessionId)).join(" ")}`);
    // Leaves something running, as an agent's shell does.
    if (step.leave)
      spawn("sh", ["-c", step.leave], { cwd, detached: true, stdio: "ignore" }).unref();
    // Waits for a file the test makes.
    if (step.hold) while (!existsSync(step.hold) && !canceled.has(sessionId)) await sleep(50);
    if (step.request) {
      const toolCallId = `call-${++calls}`;
      // `long`: a comment of that many characters, more than a job's text may hold.
      const command = step.request + (step.long ? ` # ${"x".repeat(step.long)}` : "");
      const toolCall = {
        toolCallId,
        title: command,
        kind: "execute",
        rawInput: { command },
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
      agentCapabilities: {
        loadSession: memory !== null,
        promptCapabilities: {},
        ...(process.argv.includes("--http-tools") && { mcpCapabilities: { http: true } }),
      },
      agentInfo: { name: "scripted", version: "1.0.0" },
      authMethods: [],
    });
  if (method === "session/new") {
    const sessionId = randomUUID();
    folders.set(sessionId, params.cwd);
    servers.set(sessionId, params.mcpServers ?? []);
    return answer({ sessionId });
  }
  if (method === "session/load") {
    if (!memory || !existsSync(said(params.sessionId)))
      return send({ id, error: { code: -32002, message: "No such session." } });
    folders.set(params.sessionId, params.cwd);
    servers.set(params.sessionId, params.mcpServers ?? []);
    return answer({});
  }
  if (method === "session/cancel") {
    canceled.add(params.sessionId);
    return;
  }
  if (method === "session/prompt") {
    canceled.delete(params.sessionId);
    const text = params.prompt.map((p) => (p.type === "text" ? p.text : "")).join("\n");
    if (memory) {
      mkdirSync(memory, { recursive: true });
      writeFileSync(said(params.sessionId), JSON.stringify([...heard(params.sessionId), text]));
    }
    try {
      await turn(params.sessionId, text);
    } catch (error) {
      return send({ id, error: { code: -32000, message: error.message } });
    }
    return answer({ stopReason: canceled.has(params.sessionId) ? "cancelled" : "end_turn" });
  }
  if (id !== undefined) send({ id, error: { code: -32601, message: `Unknown method ${method}` } });
});
