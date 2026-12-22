import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, onTestFinished, test } from "vitest";
import { readConfig } from "./config.ts";
import { Supervisor } from "./supervisor.ts";
import { folder } from "./test/host.ts";

type Call = { path: string; body: Record<string, unknown> };
async function node(over: Record<string, string>, heartbeat: () => [number, object]) {
  const calls: Call[] = [];
  const server = createServer(async (req, res) => {
    // The live workspace's connection is not what these tests are about.
    if (req.method !== "POST") return void res.writeHead(404).end();
    let text = "";
    for await (const chunk of req) text += String(chunk);
    const path = req.url!.split("/").at(-1)!;
    calls.push({ path, body: JSON.parse(text) });
    const [status, answer] =
      path === "enroll"
        ? [
            200,
            {
              nodeId: "node1",
              credential: "node-credential",
              organization: "Acme",
              pool: "Default",
            },
          ]
        : path === "heartbeat"
          ? heartbeat()
          : [200, { assignment: null }];
    if (path === "claim") await sleep(100);
    res.writeHead(status).end(JSON.stringify(answer));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void server.close());
  const dir = folder();
  const engine = join(dir, "engine.mjs");
  writeFileSync(engine, 'console.log("t3 v1.0.0")');
  const config = readConfig({
    SHIFT_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    SHIFT_NODE_DIR: join(dir, "node"),
    SHIFT_NODE_TOKEN: "one-time-token",
    SHIFT_NODE_ISOLATION: "process",
    SHIFT_ENGINE: engine,
    ...over,
  });
  return { calls, supervisor: await Supervisor.open(config), config };
}
const fine = (): [number, object] => [200, { acceptsWork: true, attempts: [], leaseSeconds: 6 }];
const count = (calls: Call[], path: string) => calls.filter((c) => c.path === path).length;

test("a machine short of disk takes no work and says why", async () => {
  const { supervisor, calls } = await node({ SHIFT_NODE_MIN_DISK_MB: String(2 ** 40) }, fine);
  const over = supervisor.run();
  await sleep(2500);
  supervisor.drain();
  await over;
  expect(count(calls, "claim")).toBe(0);
  expect(calls.findLast((c) => c.path === "heartbeat")!.body.lastError).toMatchObject({
    message: expect.stringContaining("disk"),
  });
});

test("a paused node keeps in touch and takes nothing", async () => {
  let paused = false;
  const { supervisor, calls } = await node({}, () => [
    200,
    { acceptsWork: !paused, attempts: [], leaseSeconds: 6 },
  ]);
  const over = supervisor.run();
  await sleep(800);
  const before = count(calls, "claim");
  expect(before).toBeGreaterThan(0);
  paused = true;
  await sleep(1500);
  const settled = count(calls, "claim");
  await sleep(1500);
  expect(count(calls, "claim")).toBe(settled);
  supervisor.drain();
  await over;
});

test("a node the hub removed stops and says what to do", async () => {
  const { supervisor, config } = await node({}, () => [
    401,
    { error: { kind: "unauthorized", message: "Unknown node." } },
  ]);
  await expect(supervisor.run()).rejects.toThrow("enroll again");
  // The folder is free again for the next try.
  await expect(Supervisor.open(config)).resolves.toBeInstanceOf(Supervisor);
});
