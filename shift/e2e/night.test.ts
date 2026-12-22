import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { job as jobs, jobSession, profile, usageDay } from "@lictory/shift-hub/db/schema";
import { createBudget, removeBudget } from "@lictory/shift-hub/domain/budgets";
import { answerRequest, messageJob } from "@lictory/shift-hub/domain/jobs";
import { createConnection } from "@lictory/shift-hub/domain/models";
import { listRequests } from "@lictory/shift-hub/domain/views";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { checkpointed, completed, parts } from "./drills.ts";
import { openFactory, script, until, type Factory } from "./world.ts";

// Everything a job depends on fails once, and nobody is there. Time runs fifteen times as fast: a
// lease is 6 seconds instead of 90, and a job is parked after 4 instead of 300.
const LEASE = 6;
const factory = await openFactory(LEASE, { SHIFT_PARK_SECONDS: "4" });
const { hub, org, dir } = factory;

/** The model provider. Tests say how it is. */
let provider: { status: number; retryAfter?: number } = { status: 200 };
const asked: number[] = [];
const server = createServer(async (req, res) => {
  for await (const _ of req);
  asked.push(provider.status);
  const { status, retryAfter } = provider;
  const headers = {
    "content-type": "application/json",
    ...(retryAfter && { "retry-after": String(retryAfter) }),
  };
  res.writeHead(status, headers).end(
    JSON.stringify(
      status === 200
        ? {
            object: "chat.completion",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "Thought." },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 600, completion_tokens: 100, total_tokens: 700 },
          }
        : { error: { message: "Not now." } },
    ),
  );
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
afterAll(() => void server.close());

// A harness that speaks to its model through the gateway, played by the scripted agent.
const bin = join(dir, "bin");
mkdirSync(bin);
writeFileSync(
  join(bin, "copilot"),
  `#!/bin/sh\nexec ${process.execPath} ${fileURLToPath(new URL("agent.mjs", import.meta.url))} "$@"\n`,
);
chmodSync(join(bin, "copilot"), 0o755);
const node = (name: string) => factory.node(name, { PATH: `${bin}:${process.env.PATH}` });

// A failure is about how a job went, so it is shown.
let latest = "";
const start = async (steps: object[]) => {
  const job = await factory.start(steps);
  latest = job.id;
  return job;
};
afterEach(async ({ task }) => {
  if (task.result?.state !== "fail") return;
  for (const e of await factory.events(latest))
    console.log(e.generation, e.type, JSON.stringify(e.data).slice(0, 300));
});

type Node = Awaited<ReturnType<Factory["node"]>>;
let first: Node;
beforeAll(async () => {
  const connectionId = await createConnection(hub, org.owner, {
    name: "Model server",
    provider: "self-hosted",
    credentialKind: "workload",
    wires: ["openai-chat"],
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    secret: "the-company-key-0123456789",
    models: [{ id: "big" }],
  });
  await hub.db
    .update(profile)
    .set({ harness: "copilot", command: null, connectionId, model: "big" })
    .where(eq(profile.id, org.profileId));
  first = await node("first");
}, 60_000);

/** Writes something, needs its model, and writes something more. */
const thinking = (n: number) => [
  { write: `before-${n}.txt`, text: "{attempt}\n", once: true },
  { model: true },
  { write: `after-${n}.txt`, text: "{attempt}\n" },
  { say: "Done." },
];
const waitsFor = (id: string, on: string) =>
  until(`the job to wait for ${on}`, async () => {
    const job = await factory.job(id);
    if (job.state === "failed") throw new Error(job.error ?? "failed");
    return job.state === "queued" && job.wait?.on === on && job;
  });
const losses = async (id: string) =>
  (await hub.db.select({ n: jobs.recoveries }).from(jobs).where(eq(jobs.id, id)))[0]!.n;
/** Done, with everything it wrote, and none of it counted against the job. */
async function whole(id: string, ...files: string[]) {
  const job = await completed(factory, id);
  const there = factory.git("ls-tree", "--name-only", job.change.branch).split("\n");
  for (const file of files) expect(there).toContain(file);
  expect(await losses(id)).toBe(0);
  return job;
}

test("a provider that is down is asked by one job now and then, and all go on when it is back", async () => {
  provider = { status: 503 };
  const [a, b] = [await start(thinking(1)), await start(thinking(2))];
  await waitsFor(a.id, "provider");
  await waitsFor(b.id, "provider");
  asked.length = 0;
  await sleep(LEASE * 2000);
  // One of them at a time, three tries each.
  expect(asked.length).toBeLessThanOrEqual(12);
  provider = { status: 200 };
  await whole(a.id, "before-1.txt", "after-1.txt");
  await whole(b.id, "before-2.txt", "after-2.txt");
});

test("a rate limit is left alone for as long as the provider asks", async () => {
  provider = { status: 429, retryAfter: 8 };
  const { id } = await start(thinking(3));
  await until("the limit", () => asked.at(-1) === 429);
  const limited = Date.now();
  await waitsFor(id, "rate_limit");
  provider = { status: 200 };
  asked.length = 0;
  await whole(id, "before-3.txt", "after-3.txt");
  expect(Date.now() - limited).toBeGreaterThan(7000);
});

test("a spent budget pauses the work until its day turns", async () => {
  const budget = await createBudget(hub, org.owner, {
    projectId: null,
    period: "day",
    limitTokens: 500,
    limitMicroUsd: null,
  });
  // The budget had room when the job began, and none when its agent asked.
  await hub.db.delete(usageDay).where(eq(usageDay.organizationId, org.organizationId));
  const gate = join(dir, "gate-budget");
  const steps = [
    ...thinking(4).slice(0, 2),
    { hold: gate },
    { model: true },
    ...thinking(4).slice(2),
  ];
  const { id } = await start(steps);
  await until("the first call", async () => (await factory.job(id)).usage.inputTokens > 0);
  writeFileSync(gate, "");
  const { wait } = await waitsFor(id, "budget");
  expect(new Date(wait!.until!).getUTCHours()).toBe(0);
  await hub.db
    .update(usageDay)
    .set({ day: sql`${usageDay.day} - 1` })
    .where(eq(usageDay.organizationId, org.organizationId));
  await removeBudget(hub, org.owner, budget);
  await whole(id, "before-4.txt", "after-4.txt");
});

test("a code host that is gone when the agent finishes gets the work when it is back", async () => {
  const gate = join(dir, "gate-host");
  const { id } = await start([...thinking(5), { hold: gate }]);
  await checkpointed(factory, id, "after-5.txt");
  const [there, away] = [join(dir, "payments.git"), join(dir, "away.git")];
  renameSync(there, away);
  writeFileSync(gate, "");
  await waitsFor(id, "host");
  const said = (await factory.events(id)).filter((e) => e.type === "message").length;
  await sleep(LEASE * 1000);
  renameSync(away, there);
  const job = await whole(id, "before-5.txt", "after-5.txt");
  // Publishing needed no agent.
  expect(job.attempts.at(-1)).toMatchObject({ reason: "publish" });
  expect((await factory.events(id)).filter((e) => e.type === "message")).toHaveLength(said);
});

test("a hub that is killed for longer than a lease finds its jobs where they were", async () => {
  const gate = join(dir, "gate-hub");
  const { id } = await start([...parts(gate), { model: true }]);
  await checkpointed(factory, id);
  const back = await factory.loseHub();
  await sleep(LEASE * 1500);
  // The agent goes on and needs its model while there is no hub.
  writeFileSync(gate, "");
  await sleep(1000);
  await back();
  const job = await whole(id, "part-1.txt", "draft.txt", "part-2.txt");
  expect(job.attempts).toHaveLength(1);
});

test("a question nobody answers costs nothing, and its answer is taken up on another machine", async () => {
  const { id } = await start([
    { write: "asked.txt", text: "{attempt}\n", once: true },
    { request: "echo allowed > allowed.txt" },
    { say: "Done." },
  ]);
  const parked = await until("the job to be parked", async () => {
    const job = await factory.job(id);
    return job.state === "waiting" && job.attempts[0]!.state !== "waiting" && job;
  });
  expect(parked.wait).toMatchObject({ on: "person" });
  await until("its engine to end", () => !factory.engines().length);

  // The machine goes for good while the job waits. That is no concern of the job's.
  first.child.kill("SIGKILL");
  const second = await node("second");
  const [request] = await listRequests(hub, org.owner, { jobId: id, open: true });
  await answerRequest(hub, org.owner, request!.id, { decision: "approve" });
  const job = await whole(id, "asked.txt", "allowed.txt");
  expect(job.attempts.map((a) => a.node)).toEqual(["first", "second"]);
  second.child.kill("SIGTERM");
  await until("the second machine to stop", () => second.child.exitCode !== null, 30_000);
});

test("a machine that dies at work loses nothing that was saved, nor what it was told", async () => {
  first.child.kill("SIGKILL");
  const dying = await node("dying");
  const gate = join(dir, "gate-node");
  const { id: next } = await start(parts(gate));
  await checkpointed(factory, next);
  // This waits in the engine for the turn to end. The conversation is kept with both.
  await messageJob(hub, org.owner, next, script([{ write: "told.txt", text: "{attempt}\n" }]));
  await until("the conversation to be kept", async () => {
    const [kept] = await hub.db.select().from(jobSession).where(eq(jobSession.jobId, next));
    return kept && kept.inputSeq > 0;
  });
  dying.child.kill("SIGKILL");
  await node("last");
  writeFileSync(gate, "");
  const job = await completed(factory, next);
  expect(factory.git("ls-tree", "--name-only", job.change.branch)).toContain("told.txt");
  expect(await losses(next)).toBeLessThanOrEqual(1);
});
