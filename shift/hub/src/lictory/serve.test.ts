import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { job, lictorySession } from "../db/schema.ts";
import { write } from "../domain/core.ts";
import { addNode, addOrganization, openWorld } from "../test/world.ts";
import { connect, handOver, listConnections } from "./connections.ts";
import { lictoryServers, runConnection } from "./effects.ts";
import { readAssignment, remember } from "./sessions.ts";

const { hub } = await openWorld({ SHIFT_URL: "https://shift.example.test" });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A Lictory with several sessions, each of which can fail by itself. */
async function many(fleetAgentId: string) {
  const organizationId = randomUUID();
  const make = (title: string) => ({
    sessionId: `${title}-${randomUUID()}`,
    leaseToken: randomUUID(),
    organizationId,
    title,
    prompt: title,
    guidance: "",
    inputCursor: 0,
    agent: { name: "Doc", fleetAgentId },
    lictory: { token: "x" },
    repository: {
      url: "https://git.example.test/acme/payments",
      branch: `work/${title}`,
      baseBranch: "main",
    },
    workItem: null,
  });
  const queue: ReturnType<typeof make>[] = [];
  const given = new Map<string, ReturnType<typeof make>>();
  const state = {
    starts: [] as string[],
    /** How often a request about the session of this name still fails. */
    failing: new Map<string, number>(),
    beats: 0,
    largest: 0,
    rate: undefined as number | undefined,
    /** Answers instead of the usual ones, by path. */
    answer: {} as Record<string, { status: number; body: unknown }>,
  };
  const expires = () => new Date(Date.now() + 90_000).toISOString();
  const http = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts).toString()) as {
      wait: number;
      sessions: { sessionId: string }[];
      events: { seq: number }[];
    };
    const path = req.url!.slice("/api/runner/v1/".length);
    const send = (data: unknown, status = 200) =>
      res.destroyed ||
      res
        .writeHead(status, { "content-type": "application/json", connection: "close" })
        .end(status === 204 ? undefined : JSON.stringify(data));
    const until = async (it: () => unknown) => {
      for (const end = Date.now() + body.wait * 1000; !it() && Date.now() < end;) await sleep(10);
    };
    const other = state.answer[path];
    if (other) return send(other.body, other.status);
    const named = { organizationId, organizationName: "Northwind" };
    if (path === "registration") return send({ ...named, personal: false, repositories: [] });
    if (path === "register")
      return send({ ...named, credential: "lcr_x" + randomUUID(), name: "S", runnerId: "r" });
    if (path === "heartbeat") {
      state.beats++;
      state.largest = Math.max(state.largest, body.sessions.length);
      return send({
        serverTime: new Date().toISOString(),
        requestsPerSecond: state.rate,
        leases: body.sessions.map(({ sessionId }) => ({
          sessionId,
          held: true,
          status: "running",
          leaseExpiresAt: expires(),
        })),
      });
    }
    if (path === "claim") {
      await until(() => queue.length || res.destroyed);
      const next = !res.destroyed && queue.shift();
      if (!next) return send(null, 204);
      given.set(next.sessionId, next);
      return send({ ...next, leaseExpiresAt: expires() });
    }
    const [, sessionId, what] = path.split("/");
    const task = given.get(sessionId!);
    const failing = (task && state.failing.get(task.title)) ?? 0;
    if (task && failing > 0 && what === "inputs") {
      state.failing.set(task.title, failing - 1);
      return send({ error: {} }, 400);
    }
    if (what === "workspace") return send({ repository: { ...task?.repository, auth: null } });
    if (what === "start") state.starts.push(task!.title);
    if (what === "inputs") await until(() => res.destroyed);
    return send({
      status: "running",
      inputs: [],
      ...(what === "events" && { acked: Math.max(...body.events.map((e) => e.seq)) }),
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw Error();
  return Object.assign(state, {
    url: `http://127.0.0.1:${address.port}`,
    queue: (title: string) => queue.push(make(title)),
    waiting: () => queue.length,
    close: () => (http.closeAllConnections(), http.close()),
  });
}

let org: Awaited<ReturnType<typeof addOrganization>>;
let remote: Awaited<ReturnType<typeof many>>;
let links: ReturnType<typeof lictoryServers>;
const jobs = () => hub.db.select().from(job).where(eq(job.organizationId, org.organizationId));
const shown = async () => (await listConnections(hub, org.owner))[0]!;
const running = (n: number) =>
  vi.waitFor(async () => expect(await jobs()).toHaveLength(n), { timeout: 5000 });
beforeEach(async () => {
  org = await addOrganization(hub);
  await addNode(hub, org.owner, org.poolId);
  remote = await many(org.agentId);
  const token = randomUUID();
  const { id } = await connect(hub, org.owner, { url: remote.url, token, repositories: [] });
  await handOver(hub, org.owner, id, { projectId: org.project.id });
  links = lictoryServers(hub);
  await links.run();
});
afterEach(async () => {
  await links.stop();
  remote.close();
});

test("a session that keeps failing harms neither the connection, nor new work, nor the others", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    remote.queue("bad");
    await running(1);
    remote.failing.set("bad", Infinity);
    remote.queue("good");
    await running(2);
    remote.queue("later");
    await running(3);
    for (let i = 0; i < 8; i++) {
      await sleep(250);
      expect(await shown()).toMatchObject({ health: "online", problem: null });
    }
    expect(remote.starts).toEqual(["bad", "good", "later"]);
    expect((await jobs()).filter((j) => j.reason)).toEqual([]);
    // It does not hurry the rounds of all either, and the log names it.
    const beats = remote.beats;
    await sleep(2500);
    expect(remote.beats).toBe(beats);
    expect(log.mock.calls.filter((call) => call.join().includes('"session":"bad-'))).toHaveLength(
      1,
    );
  } finally {
    log.mockRestore();
  }
});

test("one failed request restarts nobody's fresh job", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    remote.queue("bad");
    await running(1);
    remote.failing.set("bad", 1);
    remote.queue("fresh");
    await running(2);
    await sleep(3000);
    expect(remote.starts).toEqual(["bad", "fresh"]);
    expect((await jobs()).map((j) => j.state)).toEqual(["queued", "queued"]);
  } finally {
    log.mockRestore();
  }
});

test.each([64, 254])(
  "%i sessions that wait for a person leave the room to others",
  async (parked) => {
    if (parked > 64) remote.rate = 80;
    remote.queue("first");
    await running(1);
    await links.stop();
    const { id } = await shown();
    const [first] = await hub.db
      .select()
      .from(lictorySession)
      .where(eq(lictorySession.connectionId, id));
    const a = await readAssignment(hub, first!);
    await write(hub, org.organizationId, async (w) => {
      for (let i = 1; i <= parked; i++) {
        const copy = `${first!.jobId}-${i}`;
        await w.tx.execute(sql`insert into job select (jsonb_populate_record(j, jsonb_build_object(
        'id', ${copy}::text, 'number', ${1000 + i}::int, 'source_key', ${copy}::text,
        'state', 'waiting', 'parked_at', now()))).* from job j where j.id = ${first!.jobId}`);
        await w.tx
          .execute(sql`insert into change select (jsonb_populate_record(c, jsonb_build_object(
        'job_id', ${copy}::text))).* from change c where c.job_id = ${first!.jobId}`);
        const sessionId = `parked-${i}`;
        const given = { ...a, sessionId };
        await remember(hub, w, id, given, new Date(Date.now() + 80_000));
        await w.tx
          .update(lictorySession)
          .set({ jobId: copy })
          .where(
            and(
              eq(lictorySession.organizationId, org.organizationId),
              eq(lictorySession.connectionId, id),
              eq(lictorySession.sessionId, sessionId),
            ),
          );
      }
    });
    remote.queue("more");
    links = lictoryServers(hub);
    await links.run();
    await vi.waitFor(async () => expect(await jobs()).toHaveLength(parked + 2), {
      timeout: 40_000,
    });
    expect(await shown()).toMatchObject({ health: "online", problem: null });
    expect(remote.largest).toBeLessThanOrEqual(64);
  },
  60_000,
);

test("what keeps Lictory from being reached is shown and logged as what it is", async () => {
  await links.stop();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const { id } = await shown();
  const round = async () => {
    log.mockClear();
    await runConnection(hub, org.organizationId, id);
    const { problem, health } = await shown();
    return { problem, health, logged: log.mock.calls.join() };
  };
  const secret = { error: { message: "lcr_secret" } };
  try {
    const seen = new Set<string | null>();
    for (const [why, status, body] of [
      ["refused", 400, secret],
      ["size", 413, secret],
      ["rate", 429, secret],
      ["server", 502, "<html>lcr_secret"],
      ["answer", 200, secret],
    ] as const) {
      remote.answer.heartbeat = { status, body };
      const { problem, health, logged } = await round();
      expect(health).toBe("offline");
      expect(logged).toContain(`"why":"${why}"`);
      expect(logged).toContain(`"status":${status}`);
      expect(problem + logged).not.toContain("lcr_secret");
      seen.add(problem);
      // It is tried every two seconds, and said once.
      expect((await round()).logged).toBe("");
    }
    remote.close();
    const { problem, logged } = await round();
    expect(logged).toContain('"why":"network"');
    expect(seen.add(problem).size).toBe(6);
  } finally {
    log.mockRestore();
  }
});

test("a refused token and a server that cannot answer are told apart", async () => {
  const ask = () =>
    connect(hub, org.owner, { url: remote.url, token: randomUUID(), repositories: [] });
  remote.answer.registration = { status: 429, body: {} };
  await expect(ask()).rejects.toMatchObject({ kind: "unavailable" });
  remote.answer.registration = { status: 404, body: "Not found" };
  await expect(ask()).rejects.toMatchObject({ kind: "invalid" });
});
