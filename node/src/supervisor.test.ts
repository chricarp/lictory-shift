import { existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { assignedEnvironment } from "@lictory/shift-contracts/environment";
import { expect, onTestFinished, test, vi } from "vitest";
import { Attempt } from "./attempt.ts";
import { readConfig } from "./config.ts";
import { State } from "./state.ts";
import { Supervisor } from "./supervisor.ts";
import { docker, engine as fakeEngine, folder, git, repository } from "./test/host.ts";

type Call = { path: string; body: Record<string, unknown> };
async function node(
  over: Record<string, string>,
  heartbeat: () => [number, object],
  work: () => object | null = () => null,
) {
  const calls: Call[] = [];
  const answers: Record<string, () => object> = {
    claim: () => ({ assignment: work() }),
    events: () => ({ acked: (calls.at(-1)!.body.events as { seq: number }[]).at(-1)!.seq }),
    secrets: () => ({ secrets: [] }),
  };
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
          : [200, answers[path]?.() ?? null];
    if (path === "claim") await sleep(100);
    res.writeHead(status).end(JSON.stringify(answer));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void server.close());
  const dir = folder();
  const engine = fakeEngine(dir);
  const config = readConfig({
    SHIFT_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    SHIFT_NODE_DIR: join(dir, "node"),
    SHIFT_NODE_TOKEN: "one-time-token",
    SHIFT_NODE_ISOLATION: "process",
    SHIFT_ENGINE: engine,
    ...over,
  });
  return { calls, supervisor: await Supervisor.open(config), config, engine };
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

test("a machine whose Docker is away says so, not that its disk is full, and is soon back", async () => {
  const { path, away } = docker();
  vi.stubEnv("PATH", `${path}:${process.env.PATH}`);
  onTestFinished(() => void vi.unstubAllEnvs());
  const measure = vi.spyOn(State.prototype, "measure");
  onTestFinished(() => measure.mockRestore());
  const { supervisor, calls } = await node({ SHIFT_NODE_ISOLATION: "container" }, () => [
    200,
    // In touch every 10 seconds, so that being back soon is not by chance.
    { acceptsWork: true, attempts: [], leaseSeconds: 60 },
  ]);
  const over = supervisor.run();
  await expect.poll(() => count(calls, "claim")).toBeGreaterThan(0);
  const beat = () => calls.findLast((c) => c.path === "heartbeat")!.body;
  expect(beat()).toMatchObject({ refusing: false, lastError: null });
  writeFileSync(away, "");
  // It looks again every half minute. This is that time over.
  await (measure.mock.contexts[0] as State).measure(measure.mock.calls[0]![0]);
  await expect.poll(beat, { timeout: 15_000 }).toMatchObject({
    refusing: true,
    lastError: { message: expect.stringContaining("Docker daemon") },
  });
  const before = count(calls, "claim");
  await sleep(1500);
  expect(count(calls, "claim")).toBe(before);
  rmSync(away);
  await vi.waitUntil(() => count(calls, "claim") > before, { timeout: 10_000 });
  await expect.poll(beat).toMatchObject({ refusing: false });
  await expect.poll(beat, { timeout: 15_000 }).toMatchObject({ lastError: null });
  supervisor.drain();
  await over;
}, 40_000);

test("a full disk loses what nobody came for, also while no job ends here", async () => {
  const over = { SHIFT_NODE_MIN_DISK_MB: String(2 ** 40) };
  const { supervisor, config } = await node(over, fine);
  const kept = join(config.SHIFT_NODE_DIR, "kept");
  mkdirSync(kept);
  const leave = () => {
    for (const [name, days] of [
      ["old.a.tar.gz", 15],
      ["cut.a.tar.gz.part", 1],
      ["new.a.tar.gz", 13],
    ] as const) {
      writeFileSync(join(kept, name), "");
      const at = new Date(Date.now() - days * 86_400_000);
      utimesSync(join(kept, name), at, at);
    }
  };
  leave();
  const ended = supervisor.run();
  await vi.waitFor(() => expect(readdirSync(kept)).toEqual(["new.a.tar.gz"]), 3000);
  supervisor.drain();
  await ended;
  // And before a node starts, which itself needs a little.
  leave();
  const state = new State(config.SHIFT_NODE_DIR);
  await state.open();
  await state.close();
  expect(readdirSync(kept)).toEqual(["new.a.tar.gz"]);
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

test("a machine that was removed stops, and joins again with a fresh token", async () => {
  let removed = true;
  const { supervisor, config, calls } = await node({}, () =>
    removed ? [401, { error: { kind: "unauthorized", message: "Unknown node." } }] : fine(),
  );
  await expect(supervisor.run()).rejects.toThrow("token");
  // Started again as it is, it says the same.
  const same = await Supervisor.open({ ...config, SHIFT_NODE_TOKEN: undefined });
  await expect(same.run()).rejects.toThrow("token");
  expect(count(calls, "enroll")).toBe(1);

  // It was away when somebody removed it. Its sign-ins ended with it.
  const signIns = join(config.SHIFT_NODE_DIR, "sign-ins");
  mkdirSync(signIns, { recursive: true });
  writeFileSync(join(signIns, "con1.json"), "{}");
  const again = await Supervisor.open({ ...config, SHIFT_NODE_TOKEN: "a-fresh-token" });
  expect(existsSync(signIns)).toBe(false);
  expect(calls.at(-1)).toMatchObject({ path: "enroll", body: { token: "a-fresh-token" } });
  removed = false;
  const over = again.run();
  await expect.poll(() => count(calls, "claim")).toBeGreaterThan(0);
  again.drain();
  await over;
});
test("a machine follows its hub to another address and stays the same machine", async () => {
  const { supervisor, config, calls } = await node({}, fine);
  supervisor.drain();
  await supervisor.run();
  const moved = {
    ...config,
    SHIFT_URL: config.SHIFT_URL.replace("127.0.0.1", "localhost"),
    SHIFT_NODE_TOKEN: undefined,
  };
  for (const _ of ["the first start there", "every later one"]) {
    const there = await Supervisor.open(moved);
    there.drain();
    await there.run();
  }
  expect(count(calls, "enroll")).toBe(1);
  // One that is another's, or nobody's, does not take it in.
  await expect(
    Supervisor.open({ ...moved, SHIFT_URL: "http://127.0.0.1:1", SHIFT_NODE_TOKEN: "token" }),
  ).rejects.toThrow("did not answer");
});

const assignment = (n: number, cloneUrl: string) => ({
  attemptId: `att${n}`,
  leaseToken: `lease-token-${n}`,
  generation: 1,
  job: { id: "job", name: "PAY-1", title: "Pay", prompt: "Do it.", interactive: false, url: "" },
  repository: {
    cloneUrl,
    baseBranch: "main",
    branch: "shift/pay-1",
    resumeRef: null,
    setupCommand: null,
  },
  profile: {
    harness: "copilot",
    model: null,
    options: {},
    runtimeMode: "full-access",
    gateway: null,
    environment: {},
  },
  inputCursor: 0,
  deadline: new Date(Date.now() + 60_000).toISOString(),
  maxSeconds: 60,
});

test("drain fences a stuck attempt even while its lease is valid", async () => {
  const { url } = repository();
  const task = assignment(1, url);
  const { supervisor, config } = await node({ SHIFT_NODE_SLOTS: "1" }, fine, () => ({
    ...task,
    repository: { ...task.repository, setupCommand: "sleep 120" },
  }));
  const over = supervisor.run();
  await vi.waitUntil(() => supervisor.attempt("att1"), { timeout: 5000 });
  const { lease } = supervisor.attempt("att1")!;
  lease.renew(performance.now(), 180_000);
  const release = vi.spyOn(Attempt.prototype, "release").mockImplementationOnce(() => {});
  try {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    supervisor.drain();
    vi.advanceTimersByTime(25_000);
    expect(lease.held).toBe(true);
    vi.advanceTimersByTime(70_000);
    expect(lease.signal.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
    release.mockRestore();
    lease.lose();
    await over;
  }
  expect(existsSync(join(config.SHIFT_NODE_DIR, "leases", "att1.json"))).toBe(true);
});

test("work a killed node left on its disk is saved, or put aside when the job is another's now", async () => {
  const repo = repository();
  const base = git(repo.bare, "rev-parse", "main");
  const held = [
    { attemptId: "mine", held: true },
    { attemptId: "gone", held: false },
    // Its secret has another value now, and nobody knows the one its work may have.
    { attemptId: "blind", held: true },
  ];
  const { supervisor, config, calls } = await node({}, () => [
    200,
    { acceptsWork: true, leaseSeconds: 60, attempts: held },
  ]);
  const { SHIFT_NODE_DIR: dir } = config;
  for (const { attemptId } of held) {
    const root = join(dir, "attempts", attemptId);
    mkdirSync(join(root, "home"), { recursive: true });
    git(dir, "clone", "--quiet", repo.bare, join(root, "workspace"));
    git(join(root, "workspace"), "config", "user.name", "Agent");
    git(join(root, "workspace"), "config", "user.email", "agent@example.test");
    writeFileSync(join(root, "workspace/late.txt"), attemptId);
    const { leaseToken, ...rest } = assignment(1, repo.url);
    const work = {
      ...rest,
      profile: { ...rest.profile, helpers: [] },
      attemptId,
      environment: assignedEnvironment.parse({}),
      secretIds: attemptId === "blind" ? ["sec_old"] : [],
    };
    const start = { branch: null, base, start: base, earlier: null, undo: false };
    const begun = { assignment: work, start, heard: 0, about: null };
    const note = JSON.stringify({ attemptId, leaseToken, begun });
    writeFileSync(join(dir, "leases", `${attemptId}.json`), note);
  }
  const over = supervisor.run();
  await vi.waitUntil(() => !readdirSync(join(dir, "leases")).length, { timeout: 15_000 });
  supervisor.drain();
  await over;
  const refs = git(repo.bare, "for-each-ref", "--format=%(refname)", "refs/lictory-shift");
  expect(refs.split("\n")).toHaveLength(1);
  expect(git(repo.bare, "show", `${refs}:late.txt`)).toBe("mine");
  expect(count(calls, "release")).toBe(2);
  expect(readdirSync(join(dir, "kept"))).toEqual(["job.blind.tar.gz", "job.gone.tar.gz"]);
  expect(readdirSync(join(dir, "attempts"))).toEqual([]);
});

test("a machine that lost its engine does not take one job after another and lose them all", async () => {
  const { url } = repository();
  let given = 0;
  let broken = true;
  const { supervisor, calls, engine } = await node({ SHIFT_NODE_SLOTS: "1" }, fine, () =>
    broken ? assignment(++given, url) : null,
  );
  rmSync(engine);
  const over = supervisor.run();
  await sleep(4000);
  expect(given).toBe(1);
  expect(count(calls, "release")).toBe(1);
  // Whole again, it asks for work after its wait.
  broken = false;
  const before = count(calls, "claim");
  writeFileSync(engine, 'console.log("engine v1.0.0")');
  await vi.waitUntil(() => count(calls, "claim") > before, { timeout: 8000 });
  supervisor.drain();
  await over;
});

test("a machine whose engine is gone when it starts says so, and works once it is back", async () => {
  const { supervisor, calls, config, engine } = await node({}, fine);
  const first = supervisor.run();
  await expect.poll(() => count(calls, "claim")).toBeGreaterThan(0);
  supervisor.drain();
  await first;
  rmSync(engine);
  calls.length = 0;
  const opening = Supervisor.open({ ...config, SHIFT_NODE_TOKEN: undefined });
  await expect
    .poll(() => calls[0]?.body, { timeout: 5000 })
    .toMatchObject({
      refusing: true,
      machine: { engineVersion: "1.0.0" },
      lastError: { message: expect.stringContaining("Jobs cannot run here") },
    });
  writeFileSync(engine, 'console.log("engine v1.0.0")');
  const again = await opening;
  const over = again.run();
  await expect.poll(() => count(calls, "claim")).toBeGreaterThan(0);
  again.drain();
  await over;
}, 40_000);

test("a repository nobody can read does not hold up the work of others", async () => {
  let given = 0;
  const { supervisor, calls } = await node({ SHIFT_NODE_SLOTS: "1" }, fine, () =>
    given < 4 ? assignment(++given, "file:///nowhere") : null,
  );
  const over = supervisor.run();
  await vi.waitUntil(() => count(calls, "release") === 4, { timeout: 10_000 });
  supervisor.drain();
  await over;
});

test("a job outlives a hub that is away longer than a lease, and is given back only when it is over", async () => {
  const { url } = repository();
  let given = 0;
  let away = false;
  const held = {
    acceptsWork: true,
    leaseSeconds: 2,
    attempts: [{ attemptId: "att1", held: true }],
  };
  const { supervisor, calls } = await node(
    { SHIFT_NODE_SLOTS: "1" },
    () => (away ? [503, {}] : [200, held]),
    () => {
      if (given++) return null;
      const job = assignment(1, url);
      return { ...job, repository: { ...job.repository, setupCommand: "sleep 6" } };
    },
  );
  const over = supervisor.run();
  await vi.waitUntil(() => supervisor.attempt("att1"), { timeout: 5000 });
  const { lease } = supervisor.attempt("att1")!;
  away = true;
  await vi.waitUntil(() => !lease.held, { timeout: 5000 });
  await sleep(1500);
  expect(lease.signal.aborted).toBe(false);
  expect(count(calls, "release")).toBe(0);
  away = false;
  await lease.back();
  expect(supervisor.attempt("att1")).not.toBeNull();
  await vi.waitUntil(() => count(calls, "release") === 1, { timeout: 15_000 });
  supervisor.drain();
  await over;
});
