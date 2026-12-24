import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { afterEach, expect, test } from "vitest";
import { killGroup, run } from "../proc.ts";
import { pathsIn } from "../sandbox/sandbox.ts";
import { busy } from "./leftovers.ts";

const started: number[] = [];
afterEach(() => started.splice(0).forEach((pid) => killGroup(pid)));

/** An engine whose agent left `command` running, and a clock that jumps 20 seconds with each look. */
async function left(command: string) {
  const mark = { ...process.env, SHIFT_ATTEMPT: randomUUID() };
  // Neither the agent, a server of its own as some are, nor its tool server may count.
  const agent = `require("node:net").createServer().listen(0, "127.0.0.1", () => {
    const { spawn } = require("node:child_process");
    const command = spawn("sh", ["-c", ${JSON.stringify(command)}], { stdio: "ignore", detached: true });
    const tools = spawn("cat", { stdio: "pipe", detached: true });
    console.log(command.pid + " " + tools.pid);
  })`;
  const engine = spawn(
    process.execPath,
    [
      "-e",
      `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(agent)}], { stdio: "inherit" })`,
      "/shift.mjs",
    ],
    { env: mark, detached: true, stdio: ["ignore", "pipe", "inherit"] },
  );
  const pids = await new Promise((resolve) => engine.stdout.once("data", resolve));
  started.push(engine.pid!, ...String(pids).split(" ").map(Number));
  await new Promise((resolve) => setTimeout(resolve, 700));
  let clock = 0;
  const root = tmpdir();
  return busy(
    {
      engine: [process.execPath],
      paths: { ...pathsIn(root), root },
      run: (argv, options) => run(argv, { ...options, env: mark }),
    },
    () => (clock += 20_000),
  );
}
const looks = async (look: (watching: boolean) => Promise<boolean>, watching = false) => {
  const seen = [];
  for (let i = 0; i < 6; i++) seen.push(await look(watching));
  return seen;
};
const server = `exec ${process.execPath} -e 'require("node:http").createServer().listen(0, "127.0.0.1")'`;

test("a quiet server is let go after a while", async () => {
  const seen = await looks(await left(server));
  expect(seen[0]).toBe(true);
  expect(seen.at(-1)).toBe(false);
});
test("a command that ends by itself is waited for, however quiet it is", async () => {
  expect(await looks(await left("sleep 30"))).not.toContain(false);
});
test("a watcher is let go, and so is what has ended", async () => {
  expect((await looks(await left("sleep 30"), true)).at(-1)).toBe(false);
  expect(await looks(await left("true"))).not.toContain(true);
});
