import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import postgres from "postgres";

// What the model gateway adds: `node scripts/bench-gateway.ts` with the test database up. Provider, hub
// and agents are processes of their own. Fifty streams of 50 events a second run straight to the
// provider and then through the hub; each event carries the time it was sent.

const STREAMS = 50;
const SECONDS = 5;
const EVERY_MS = 20;
const now = () => performance.timeOrigin + performance.now();
const say = (message: object) => process.send!(message);
const hear = async <T>(child: ChildProcess) => (await once(child, "message"))[0] as T;
const at = (sorted: number[], share: number) =>
  Number(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]!.toFixed(2));
const summary = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b);
  return { p50: at(sorted, 0.5), p95: at(sorted, 0.95), p99: at(sorted, 0.99), max: at(sorted, 1) };
};

async function provider() {
  const { events } = await import("../src/gateway/test/provider.ts");
  const line = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
  const all = events["anthropic-messages"]();
  const server = http.createServer((request, response) => {
    request.resume().on("end", () => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(line(all[0]));
      const short = request.headers["anthropic-beta"] === "short";
      let left = short ? 0 : (SECONDS * 1000) / EVERY_MS;
      const timer = setInterval(
        () => {
          if (left-- > 0)
            return void response.write(
              line({
                type: "content_block_delta",
                sent: now(),
                delta: { type: "text_delta", text: "x".repeat(120) },
              }),
            );
          clearInterval(timer);
          response.end(line(all.at(-2)));
        },
        short ? 0 : EVERY_MS,
      );
      response.on("close", () => clearInterval(timer));
    });
  });
  server.listen(0, "127.0.0.1", () => say({ port: (server.address() as AddressInfo).port }));
}

async function hub(databaseUrl: string, providerUrl: string) {
  const { migrateDatabase } = await import("../src/db/migrate.ts");
  const { connect } = await import("../src/db/client.ts");
  const { configSchema } = await import("../src/config.ts");
  const { openBus } = await import("../src/live/bus.ts");
  const { createApp } = await import("../src/app.ts");
  const { createAuth } = await import("../src/auth/auth.ts");
  const { addShop, addModel, listen, runJob } = await import("../src/gateway/test/attempt.ts");
  const { createBudget } = await import("../src/domain/budgets.ts");
  await migrateDatabase(databaseUrl);
  const connection = connect(databaseUrl, 20);
  const config = configSchema.parse({
    SHIFT_URL: "http://shift.test",
    SHIFT_DATABASE_URL: databaseUrl,
    SHIFT_SECRET: "bench-secret-bench-secret-bench-secret",
    SHIFT_ENCRYPTION_KEY: "ab".repeat(32),
    SHIFT_LOCAL_REPOSITORIES: "true",
  });
  const world = { db: connection.db, config, bus: await openBus(connection.sql) };
  const shop = await addShop(world);
  const { profileId } = await addModel(world, shop, providerUrl);
  const keys: string[] = [];
  for (let i = 0; i < STREAMS; i++)
    keys.push((await runJob(world, shop, profileId)).assignment!.profile.gateway!.key);
  await world.db.execute("update attempt set lease_expires_at = now() + interval '1 hour'");
  const server = await listen(createApp(world, createAuth(config, connection.db)));
  process.on("message", async (what) => {
    if (what === "budget")
      await createBudget(world, shop.owner, {
        projectId: null,
        period: "day",
        limitMicroUsd: null,
        limitTokens: 1e12,
      });
    global.gc!();
    const { rss, heapUsed } = process.memoryUsage();
    say({ rss, heapUsed, cpu: process.cpuUsage() });
  });
  say({ url: server.url, keys });
}

async function agents() {
  const agent = new http.Agent({ keepAlive: true, maxSockets: Infinity });
  const call = (url: string, key: string, short: boolean) =>
    new Promise<{ first: number; delays: number[] }>((resolve, reject) => {
      const from = now();
      const body = JSON.stringify({
        model: "big",
        stream: true,
        max_tokens: 1000,
        messages: [{ role: "user", content: "y".repeat(100_000) }],
      });
      const request = http.request(
        `${url}/v1/messages`,
        {
          method: "POST",
          agent,
          headers: {
            "x-api-key": key,
            "content-length": body.length,
            ...(short && { "anthropic-beta": "short" }),
          },
        },
        (response) => {
          let first = 0;
          const delays: number[] = [];
          if (response.statusCode !== 200) reject(new Error(`Status ${response.statusCode}`));
          response.on("data", (chunk: Buffer) => {
            const time = now();
            first ||= time - from;
            for (const [, sent] of chunk.toString().matchAll(/"sent":([\d.]+)/g))
              delays.push(time - Number(sent));
          });
          response.on("end", () => resolve({ first, delays }));
          response.on("error", reject);
        },
      );
      request.on("error", reject);
      request.end(body);
    });
  process.on(
    "message",
    async ({ url, keys, mode }: { url: string; keys: string[]; mode: string }) => {
      if (mode === "one") {
        const firsts: number[] = [];
        for (let i = 0; i < 120; i++)
          firsts.push((await call(url, keys[i % keys.length]!, true)).first);
        return say({ firstByteMs: summary(firsts.slice(20)) });
      }
      const results = await Promise.all(keys.map((key) => call(url, key, false)));
      say({
        firstByteMs: summary(results.map((r) => r.first)),
        eventMs: summary(results.flatMap((r) => r.delays)),
        events: results.reduce((n, r) => n + r.delays.length, 0),
      });
    },
  );
  say({ ready: true });
}

async function main() {
  const { adminUrl, databaseUrl } = await import("../src/test/database.ts");
  const admin = postgres(adminUrl, { max: 1 });
  const name = `shift_bench_${process.pid}`;
  await admin.unsafe(`create database "${name}"`);
  const children: ChildProcess[] = [];
  const start = (...args: string[]) => {
    const child = fork(import.meta.filename, args, { execArgv: ["--expose-gc"] });
    children.push(child);
    return child;
  };
  try {
    const upstream = start("provider");
    const direct = `http://127.0.0.1:${(await hear<{ port: number }>(upstream)).port}`;
    const middle = start("hub", databaseUrl(name), direct);
    const { url, keys } = await hear<{ url: string; keys: string[] }>(middle);
    const clients = start("agents");
    await hear(clients);
    type Load = { rss: number; heapUsed: number; cpu: NodeJS.CpuUsage };
    const load = async (what = "load") => {
      middle.send(what);
      return hear<Load>(middle);
    };
    const run = async (mode: string, to: string) => {
      clients.send({ url: to, keys, mode });
      return hear<object>(clients);
    };
    const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);
    for (const [label, to] of [
      ["straight to the provider", direct],
      ["through the gateway", `${url}/gateway`],
      ["through the gateway, with a budget", `${url}/gateway`],
    ] as const) {
      if (label.includes("budget")) await load("budget");
      console.log(label);
      console.log("  one call at a time", JSON.stringify(await run("one", to)));
      const before = await load();
      const running = run("many", to);
      await new Promise((resolve) => setTimeout(resolve, (SECONDS * 1000) / 2));
      const during = await load();
      console.log(`  ${STREAMS} streams`, JSON.stringify(await running));
      const after = await load();
      if (to !== direct)
        console.log(
          `  hub: ${mb(before.rss)} MB before, ${mb(during.rss)} MB during (heap ${mb(before.heapUsed)} → ${mb(during.heapUsed)}), ` +
            `${Math.round((after.cpu.user + after.cpu.system - before.cpu.user - before.cpu.system) / 1000 / SECONDS / 10)} % of a core`,
        );
    }
  } finally {
    for (const child of children) child.kill();
    await admin.unsafe(`drop database if exists "${name}" with (force)`);
    await admin.end();
  }
}

const [role, ...args] = process.argv.slice(2);
if (role === "provider") await provider();
else if (role === "hub") await hub(args[0]!, args[1]!);
else if (role === "agents") await agents();
else await main();
