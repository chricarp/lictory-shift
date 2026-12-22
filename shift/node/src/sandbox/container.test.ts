import { randomBytes } from "node:crypto";
import { afterAll, expect, test } from "vitest";
import { readConfig } from "../config.ts";
import { containerHost } from "./container.ts";

/** The engine image, from `node deploy/engine/build.ts`. */
const image = process.env.SHIFT_E2E_IMAGE;
const node = () =>
  containerHost({
    nodeId: `test-${randomBytes(4).toString("hex")}`,
    config: readConfig({
      SHIFT_URL: "http://127.0.0.1:1",
      SHIFT_NODE_IMAGE: image,
      SHIFT_NODE_MEMORY_MB: "600",
      SHIFT_NODE_CPUS: "1",
    }),
  });
const id = () => randomBytes(8).toString("hex");
const host = node();
const other = node();
afterAll(async () => {
  if (image) await Promise.all([host.sweep(), other.sweep()]);
}, 60_000);

test.skipIf(!image)(
  "two jobs of one machine cannot reach each other",
  async () => {
    const [a, b] = await Promise.all([host.open(id()), host.open(id())]);
    const serve = `require("http").createServer((_, r) => r.end("hello")).listen(3773, "0.0.0.0")`;
    const serving = a.run(["node", "-e", serve]).catch(() => {});
    const reach = (address: string) => ["curl", "-sS", "--max-time", "3", `http://${address}:3773`];
    const address = (await a.run(["hostname", "-i"])).stdout.trim();
    expect((await a.run(["sh", "-c", `sleep 1; ${reach(address).join(" ")}`])).stdout).toBe(
      "hello",
    );
    const across = await b.run(reach(address));
    expect(across).toMatchObject({ stdout: "" });
    expect(across.code).not.toBe(0);

    // Another node on the machine leaves them alone; their own ends both.
    expect(await other.sweep()).toBe(0);
    expect((await b.run(["true"])).code).toBe(0);
    expect(await host.sweep()).toBe(2);
    await serving;
    expect((await b.ended).error).toBeUndefined();
  },
  60_000,
);

test.skipIf(!image)(
  "a command that takes too long is ended inside, and memory has a limit",
  async () => {
    const sandbox = await host.open(id());
    const slow = await sandbox.run(["sh", "-c", "sleep 60 & echo $!; wait"], { timeoutMs: 1000 });
    expect(slow.code).toBe(124);
    const hungry = await sandbox.run(
      ["node", "-e", "for (const a = []; ; ) a.push(Buffer.alloc(5e7, 1))"],
      {
        timeoutMs: 30_000,
      },
    );
    expect(hungry.code).not.toBe(0);
    await sandbox.destroy();
  },
  60_000,
);
