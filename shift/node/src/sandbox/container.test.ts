import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { readConfig } from "../config.ts";
import { inspect } from "../machine.ts";
import { Egress } from "../egress.ts";
import { busy } from "../engine/leftovers.ts";
import { containerHost } from "./container.ts";
import type { Sandbox } from "./sandbox.ts";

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
const filtered = node();
afterAll(async () => {
  if (image) await Promise.all([host, other, filtered].map((h) => h.sweep()));
}, 60_000);

test.skipIf(!image)(
  "image settings and the attempt reach the engine, and no other supervisor marker",
  async () => {
    const attemptId = id();
    const s = await host.open(attemptId);
    try {
      const pre = "/shift/check.mjs";
      await s.run(["sh", "-c", "cat > " + pre], {
        stdin:
          'import {writeFileSync} from "node:fs";writeFileSync("/shift/seen",JSON.stringify([process.env.COREPACK_ENABLE_DOWNLOAD_PROMPT,process.env.SHIFT_CONTAINER,process.env.SHIFT_ATTEMPT]));process.exit(0)',
      });
      await s.start(() => [], {}, pre);
      await s.ended;
      expect(JSON.parse((await s.run(["cat", "/shift/seen"])).stdout)).toEqual([
        "0",
        null,
        attemptId,
      ]);
    } finally {
      await s.destroy();
    }
  },
  60000,
);

test.skipIf(!image)(
  "what an agent left running is told from the sandbox's own processes",
  async () => {
    const s = await host.open(id());
    try {
      const pre = "/shift/shift.mjs";
      await s.run(["sh", "-c", "cat > " + pre], {
        stdin: `import {spawn} from "node:child_process";
          spawn("sh",["-c","until [ -e /shift/go ]; do sleep 0.1; done"],{detached:true,stdio:"ignore"});
          await new Promise(()=>setTimeout(()=>{},60000))`,
      });
      await s.start(() => [], {}, pre);
      const look = busy(s);
      await expect.poll(() => look(false)).toBe(true);
      await s.run(["touch", "/shift/go"]);
      await expect.poll(() => look(false), { timeout: 10_000 }).toBe(false);
    } finally {
      await s.destroy();
    }
  },
  60000,
);

test.skipIf(!image)(
  "two unfiltered jobs of one machine cannot reach each other",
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

describe.skipIf(!image)("a filtered job", () => {
  const refused: string[] = [];
  let sandbox: Sandbox;
  let hub: Server;
  let address = "";
  beforeAll(async () => {
    if (!image) return;
    hub = createServer((_, res) => res.end("the hub")).listen(0, "127.0.0.1");
    await once(hub, "listening");
    address = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`;
    const egress = new Egress(
      { mode: "allowlist", allow: ["registries", "github.com"], project: null, hub: address },
      (target) => refused.push(target),
    );
    // A node of its own: the tests beside this one sweep theirs.
    sandbox = await filtered.open(id(), egress);
  }, 60_000);
  afterAll(async () => {
    hub?.close();
    await sandbox?.destroy();
  }, 60_000);
  const sh = (command: string) =>
    sandbox.run(["sh", "-c", command], { cwd: sandbox.paths.tmp, timeoutMs: 90_000 });

  test("has loopback only, no names, and the hub", async () => {
    expect((await sh("ls /sys/class/net")).stdout.trim()).toBe("lo");
    expect((await sh("getent hosts registry.npmjs.org")).code).not.toBe(0);
    expect((await sh("curl -sS --noproxy '*' --max-time 5 https://1.1.1.1")).code).not.toBe(0);
    expect((await sh(`curl -sS ${sandbox.hubUrl(address)}`)).stdout).toBe("the hub");
    const other = await sh("curl -sS https://example.com");
    expect(other.code).not.toBe(0);
    expect((await sh("curl -s http://169.254.169.254/latest/meta-data/")).stdout).toContain(
      "169.254.169.254",
    );
    expect(refused).toEqual(["example.com:443", "169.254.169.254:80"]);
  });

  test.concurrent.each([
    [
      "npm",
      "mkdir npm && cd npm && npm init -y >/dev/null && npm install --no-audit --no-fund is-number && test -d node_modules/is-number",
    ],
    [
      "pnpm",
      "mkdir pnpm && cd pnpm && pnpm init >/dev/null && pnpm add is-odd && test -d node_modules/is-odd",
    ],
    [
      "pip",
      "python3 -m venv venv && venv/bin/pip install --quiet idna && venv/bin/python -c 'import idna'",
    ],
    [
      "yarn 4",
      `mkdir yarn && cd yarn && echo '{"name":"a","packageManager":"yarn@4.9.2"}' > package.json && touch yarn.lock && yarn add is-even && grep -q is-even yarn.lock`,
    ],
    [
      "uv",
      "uv venv uv && uv pip install --python uv/bin/python idna && uv/bin/python -c 'import idna'",
    ],
    ["git", "git ls-remote https://github.com/octocat/Hello-World.git HEAD"],
    [
      "node",
      `node -e 'fetch("https://registry.npmjs.org/is-number").then((r) => process.exit(r.ok ? 0 : 1))'`,
    ],
  ])(
    "%s finds the way out",
    async (_, command) => expect(await sh(command)).toMatchObject({ code: 0 }),
    120_000,
  );
});

test.skipIf(!image)(
  "a command that takes too long is ended inside, and memory has a limit",
  async () => {
    const sandbox = await host.open(id());
    const slow = await sandbox.run(["sh", "-c", "sleep 60 & echo $!; wait"], { timeoutMs: 1000 });
    expect(slow.code).toBe(124);
    expect(await sandbox.starved()).toBe(false);
    const hungry = await sandbox.run(
      ["node", "-e", "for (const a = []; ; ) a.push(Buffer.alloc(5e7, 1))"],
      {
        timeoutMs: 30_000,
      },
    );
    expect(hungry.code).not.toBe(0);
    // Its agent only saw that something ended.
    expect(await sandbox.starved()).toBe(true);
    await sandbox.destroy();
  },
  60_000,
);

test.skipIf(!image)(
  "the node finds every agent of the image, or the hub would never send it their jobs",
  async () => {
    const { harnesses } = await inspect(host, ["node"]);
    expect(harnesses.map((h) => h.id)).toEqual(
      expect.arrayContaining(["claude", "codex", "copilot", "opencode", "pi"]),
    );
  },
  60_000,
);

test.skipIf(!image)(
  "a container that is held still goes on where it was",
  async () => {
    const sandbox = await host.open(id());
    let over = false;
    const work = sandbox
      .run(["sh", "-c", "for i in 1 2 3 4 5 6; do sleep 0.2; done; echo done"])
      .finally(() => (over = true));
    await sleep(300);
    await sandbox.freeze(true);
    await sleep(2500);
    expect(over).toBe(false);
    await sandbox.freeze(false);
    expect((await work).stdout).toBe("done\n");
    await sandbox.destroy();
  },
  60_000,
);
