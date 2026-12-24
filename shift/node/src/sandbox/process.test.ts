import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, onTestFinished, test, vi } from "vitest";
import { folder } from "../test/host.ts";
import { processHost } from "./process.ts";

const alive = (pid: number) => {
  try {
    // A killed process stays in the list until its parent looks.
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
};
const gone = async (pids: number[]) => {
  for (let i = 0; i < 100 && pids.some(alive); i++) await sleep(50);
  return !pids.some(alive);
};
/** An engine that starts one process in its group and one that leaves it. */
const engine = (dir: string) => {
  const file = join(dir, "engine.mjs");
  writeFileSync(
    file,
    `import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs";
const a = spawn("sleep", ["300"]); const b = spawn("sleep", ["300"], { detached: true, stdio: "ignore" }); b.unref();
writeFileSync("pids", JSON.stringify([process.pid, a.pid, b.pid])); writeFileSync("env", JSON.stringify(process.env));`,
  );
  return file;
};
const read = async (file: string) => {
  // It is written while we look.
  for (let i = 0; i < 200; i++) {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      await sleep(25);
    }
  }
  throw new Error(`${file} never held JSON.`);
};

test.skipIf(process.platform !== "linux")(
  "stopping ends all an engine started, and it saw nothing of the node",
  async () => {
    const dir = folder();
    process.env.SHIFT_NODE_TOKEN = "one-time-token";
    onTestFinished(() => void delete process.env.SHIFT_NODE_TOKEN);
    const sandbox = await processHost({
      dir: join(dir, "attempts"),
      nodeId: "n1",
      engine: engine(dir),
    }).open(`att-${process.pid}`);
    onTestFinished(() => sandbox.destroy());
    await sandbox.start(() => [], { GIVEN: "yes" });
    const pids = await read(join(sandbox.paths.workspace, "pids"));
    const env = await read(join(sandbox.paths.workspace, "env"));
    expect(env).toMatchObject({ GIVEN: "yes", HOME: sandbox.paths.home });
    expect(JSON.stringify(env)).not.toContain("one-time-token");
    await sandbox.stop();
    expect(await gone(pids)).toBe(true);
    // The work is still there to be taken out.
    expect((await sandbox.run(["ls"])).stdout).toContain("pids");
    await sandbox.destroy();
    expect(existsSync(sandbox.paths.root)).toBe(false);
  },
);

test.skipIf(process.platform !== "linux").each(["at work", "held still"])(
  "a killed supervisor leaves nothing running that was %s",
  async (how) => {
    const dir = folder();
    const code = `const { processHost } = await import(${JSON.stringify(new URL("process.ts", import.meta.url).href)});
const s = await processHost({ dir: ${JSON.stringify(join(dir, "attempts"))}, nodeId: "n2", engine: ${JSON.stringify(engine(dir))} }).open("att2");
await s.start(() => [], {}); setInterval(() => {}, 1000);
${how === "at work" ? "" : `setTimeout(() => s.freeze(true).then(() => console.log("held")), 500);`}`;
    const supervisor = spawn(process.execPath, ["--input-type=module", "-e", code], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    const pids = await read(join(dir, "attempts/att2/workspace/pids"));
    if (how !== "at work") await once(supervisor.stdout!, "data");
    expect(pids.every(alive)).toBe(true);
    supervisor.kill("SIGKILL");
    await once(supervisor, "exit");
    expect(await gone(pids)).toBe(true);
  },
);

test.skipIf(process.platform !== "linux")(
  "a node ends its own leftovers and nobody else's",
  async () => {
    const dir = folder();
    const start = (nodeId: string) => {
      const child = spawn("sleep", ["300"], {
        env: { PATH: process.env.PATH!, SHIFT_NODE_ID: nodeId },
      });
      onTestFinished(() => void child.kill("SIGKILL"));
      return child.pid!;
    };
    const [mine, theirs] = [start("n3"), start("n3-other")];
    await sleep(100);
    expect(
      await processHost({ dir: join(dir, "attempts"), nodeId: "n3", engine: "none" }).sweep(),
    ).toBe(1);
    expect(await gone([mine])).toBe(true);
    expect(alive(theirs)).toBe(true);
  },
);

test.skipIf(process.platform !== "linux")(
  "a sandbox that is held still does nothing, and goes on where it was",
  async () => {
    const dir = folder();
    const file = join(dir, "engine.mjs");
    writeFileSync(
      file,
      `import { writeFileSync } from "node:fs"; let n = 0; setInterval(() => writeFileSync("n", String(++n)), 20);`,
    );
    const sandbox = await processHost({
      dir: join(dir, "attempts"),
      nodeId: "n4",
      engine: file,
    }).open("att4");
    onTestFinished(() => sandbox.destroy());
    await sandbox.start(() => [], {});
    const count = join(sandbox.paths.workspace, "n");
    await read(count);
    await sandbox.freeze(true);
    await sleep(100);
    const held = readFileSync(count, "utf8");
    await sleep(300);
    expect(readFileSync(count, "utf8")).toBe(held);
    await sandbox.freeze(false);
    await vi.waitUntil(() => Number(readFileSync(count, "utf8")) > Number(held), 5000);
  },
);
