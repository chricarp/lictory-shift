import { ONLINE_SECONDS, type Cause } from "@lictory/shift-contracts";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { member } from "../db/auth-schema.ts";
import {
  attempt,
  breaker,
  job,
  modelConnection,
  node,
  agent,
  project,
  workerPass,
} from "../db/schema.ts";
import { addMember, addNode, addOrganization, openWorld } from "../test/world.ts";
import { attention } from "./attention.ts";
import { readBand } from "./band.ts";
import { callFailed, callWorked, closeBreaker, reportFailure } from "./breaker.ts";
import { write } from "./core.ts";
import { MODEL_SECRET } from "./model-access.ts";
import { listAgents } from "./models.ts";
import { storeSecret } from "./secrets.ts";
import { emergencyStop, readStop, resumeEverything, setNode } from "./fleet.ts";
import {
  answerRequest,
  cancelJob,
  finishJob,
  holdJob,
  interruptJob,
  keepJobOpen,
  messageJob,
  resumeJob,
  retryJob,
  startJob,
} from "./jobs.ts";
import {
  appendEvents,
  checkpointPrefix,
  claim,
  finished,
  heartbeat,
  readInputs,
  released,
  started,
  type NodeRow,
} from "./leases.ts";
import { keepPresence, MAX_RECOVERIES, recoverLost } from "./recovery.ts";
import { listRequests, readJob } from "./views.ts";

const { hub } = await openWorld();
let org: Awaited<ReturnType<typeof addOrganization>>;
let first: NodeRow;
let second: NodeRow;
beforeEach(async () => {
  org = await addOrganization(hub);
  first = (await addNode(hub, org.owner, org.poolId)).node;
  second = (await addNode(hub, org.owner, org.poolId, {}, "node-2")).node;
  await hub.db.delete(workerPass);
});

const sha = (n: number) => String(n).repeat(40).slice(0, 40);
const start = async (over: Partial<Parameters<typeof startJob>[2]> = {}) =>
  (
    await startJob(hub, org.owner, {
      projectId: org.project.id,
      title: "Fix the rounding",
      task: "Totals are off by a cent.",
      ...over,
    })
  ).job;
const status = (id: string) => readJob(hub, org.owner, id);
/** What the backoff would do by itself, now. */
const skipWait = (id: string) => hub.db.update(job).set({ notBefore: null }).where(eq(job.id, id));

type Given = NonNullable<Awaited<ReturnType<typeof claim>>>;
/** One attempt as a node sees it, with its own event numbers. */
async function run(by = first) {
  const given = (await claim(hub, by))!;
  expect(given).not.toBeNull();
  const { leaseToken } = given;
  await started(hub, by, given.attemptId, { leaseToken, baseSha: sha(1) });
  let seq = 0;
  const say = (type: string, data: Record<string, unknown>) =>
    appendEvents(hub, by, given.attemptId, {
      leaseToken,
      events: [{ seq: ++seq, type: type as "status", at: new Date().toISOString(), data }],
    });
  return {
    given,
    say,
    idle: (failed = false) => say("status", { phase: "idle", failed }),
    ask: (kind: "permission" | "question", title: string) =>
      say("request", {
        requestId: `r${seq + 1}`,
        kind,
        title,
        action: { command: title },
        options: [],
      }),
    save: (n: number) =>
      say("checkpoint", {
        ref: `${checkpointPrefix(given.job.id, given.generation)}${n}`,
        sha: sha(n),
      }),
    inputs: async (after = given.inputCursor) =>
      (await readInputs(hub, by, given.attemptId, leaseToken, after)).inputs,
    end: (outcome: "completed" | "failed", error: string | null = null, cause?: Cause) =>
      finished(hub, by, given.attemptId, {
        leaseToken,
        outcome,
        error,
        ...(cause && { cause }),
        summary: null,
        pushed: null,
        lastSeq: seq,
        usage: null,
      }),
    release: (over: { reason?: string; cause?: Cause; parked?: boolean }) =>
      released(hub, by, given.attemptId, { leaseToken, reason: "Gave up.", lastSeq: seq, ...over }),
  };
}
const beat = async (by: NodeRow, ...attempts: Given[]) =>
  (await heartbeat(hub, by, { machine: by.machine, attempts, lastError: null })).attempts.map(
    (a) => a.held,
  );
const silence = (given: Given, ago = "1 second") =>
  hub.db
    .update(attempt)
    .set({ leaseExpiresAt: sql`now() - ${ago}::interval` })
    .where(eq(attempt.id, given.attemptId));
const lose = async (given: Given) => {
  await silence(given);
  await recoverLost(hub);
};
const question = async (jobId: string) =>
  (await listRequests(hub, org.owner, { jobId, open: true }))[0]!;

describe("what passes by itself", () => {
  test.each<Cause>(["node", "hub", "host", "provider"])(
    "a job given back over %s waits, however often, and is never failed for it",
    async (cause) => {
      const row = await start();
      for (let i = 0; i < MAX_RECOVERIES + 2; i++) {
        await hub.db.delete(breaker);
        await skipWait(row.id);
        await (await run()).release({ cause, reason: "Away." });
      }
      const [now] = await hub.db.select().from(job).where(eq(job.id, row.id));
      expect(now).toMatchObject({ state: "queued", recoveries: 0, wait: { on: cause } });
    },
  );

  test("the first machine a job loses costs it no pause", async () => {
    const row = await start();
    await lose((await run()).given);
    expect((await claim(hub, second))?.job.id).toBe(row.id);
  });

  test("a job that keeps saving something new may lose the same machine any number of times", async () => {
    const row = await start();
    for (let i = 1; i <= MAX_RECOVERIES + 2; i++) {
      await skipWait(row.id);
      const a = await run();
      await a.save(i + 1);
      await lose(a.given);
    }
    expect((await status(row.id)).state).toBe("queued");
  });

  test("a job that takes one machine after another down waits longer each time and then stops, whatever it saves", async () => {
    const row = await start();
    const pauses: number[] = [];
    for (let i = 1; i <= MAX_RECOVERIES + 1; i++) {
      expect((await status(row.id)).state).toBe("queued");
      await skipWait(row.id);
      const a = await run((await addNode(hub, org.owner, org.poolId, {}, `lost-${i}`)).node);
      await a.save(i + 1);
      await lose(a.given);
      const [now] = await hub.db.select().from(job).where(eq(job.id, row.id));
      if (now!.state === "queued") pauses.push(now!.notBefore ? +now!.notBefore - Date.now() : 0);
    }
    expect(pauses[0]).toBe(0);
    expect(pauses[2]).toBeGreaterThan(pauses[1]!);
    expect(await status(row.id)).toMatchObject({ state: "failed" });
  });

  test("memory that runs out again and again fails the job and says so", async () => {
    const row = await start();
    for (let i = 0; i <= MAX_RECOVERIES; i++) {
      await skipWait(row.id);
      await (await run()).release({ cause: "memory", reason: "It ran out of memory." });
    }
    expect(await status(row.id)).toMatchObject({ state: "failed", cause: "memory" });
    const bars = (await readBand(hub, org.owner, { hours: 1 })).bars;
    expect(bars.filter((b) => b.outcome === "failed").map((b) => b.jobId)).toEqual([row.id]);
  });

  test("a workspace that cannot be prepared fails at once, before the agent", async () => {
    const row = await start({ baseBranch: "gone" });
    const given = (await claim(hub, first))!;
    await finished(hub, first, given.attemptId, {
      leaseToken: given.leaseToken,
      outcome: "failed",
      cause: "setup",
      error: "The branch gone does not exist.",
      summary: null,
      pushed: null,
      lastSeq: 0,
      usage: null,
    });
    expect(await status(row.id)).toMatchObject({ state: "failed", cause: "setup" });
    await retryJob(hub, org.owner, row.id, { baseBranch: "main", message: "Use main." });
    const again = (await claim(hub, first))!;
    expect(again.repository.baseBranch).toBe("main");
    expect(again.job.prompt).toContain("Use main.");
  });
});

describe("a connection that is down", () => {
  const connect = async () => {
    const id = `mc${org.organizationId}`;
    await hub.db.insert(modelConnection).values({
      id,
      organizationId: org.organizationId,
      name: "Model server",
      provider: "self-hosted",
      credentialKind: "workload",
      wires: ["anthropic-messages"],
      models: [{ id: "m", label: "m" }],
    });
    await hub.db
      .update(agent)
      .set({ connectionId: id, model: "m" })
      .where(eq(agent.id, org.agentId));
    return { id, name: "Model server" };
  };
  const call = (given: Given, connection: { id: string; name: string }) => ({
    organizationId: org.organizationId,
    attemptId: given.attemptId,
    connection,
  });
  const down = { cause: "provider", text: "Model server is not answering." } as const;

  test("nothing starts on it, one job tries it, and its success lets the others go", async () => {
    const connection = await connect();
    const a = await start();
    const b = await start();
    const one = await run();
    for (let i = 0; i < 3; i++) await callFailed(hub, call(one.given, connection), down);
    expect(await status(a.id)).toMatchObject({
      state: "running",
      wait: { on: "provider", connectionId: connection.id },
    });
    await one.end("failed", "API error");
    expect(await status(a.id)).toMatchObject({
      state: "queued",
      wait: { on: "provider", connectionId: connection.id },
    });
    expect((await status(b.id)).wait).toMatchObject({ on: "provider", text: down.text });
    await skipWait(a.id);
    expect(await claim(hub, first)).toBeNull();

    // Its time has come: exactly one of them finds out.
    await hub.db.update(breaker).set({ until: sql`now() - interval '1 second'` });
    const claims = await Promise.all([claim(hub, first), claim(hub, second)]);
    const [probe, none] = claims[0] ? claims : [claims[1], claims[0]];
    expect(probe).not.toBeNull();
    expect(none).toBeNull();
    await callWorked(hub, call(probe!, connection));
    expect(await claim(hub, second)).not.toBeNull();
  });

  test("a probe that dies leaves its turn to the next job", async () => {
    const connection = await connect();
    await start();
    await start();
    await start();
    const one = await run();
    for (let i = 0; i < 3; i++) await callFailed(hub, call(one.given, connection), down);
    await hub.db.update(breaker).set({ until: sql`now() - interval '1 second'` });
    const probe = (await claim(hub, second))!;
    await lose(probe);
    expect(await claim(hub, second)).not.toBeNull();
  });

  test("a limit the provider gives a time for is waited for exactly that long", async () => {
    const connection = await connect();
    const row = await start();
    const a = await run();
    const until = new Date(Date.now() + 600_000);
    await callFailed(hub, call(a.given, connection), {
      cause: "rate_limit",
      text: "Limited.",
      until,
    });
    await a.end("failed", "429");
    expect((await status(row.id)).wait).toMatchObject({
      on: "rate_limit",
      until: until.toISOString(),
    });
    expect(await claim(hub, first)).toBeNull();
    // Somebody looked and it answers again: nobody waits for the rest of that time.
    await write(hub, org.organizationId, (w) => closeBreaker(w, "model", connection.id));
    expect(await claim(hub, first)).toMatchObject({ attemptId: expect.any(String) });
  });

  test("each time it is tried again, people hear when the next time is", async () => {
    const connection = await connect();
    await start();
    const a = await run();
    let heard = 0;
    const stop = hub.bus.subscribe((n) => {
      if (n.topic === "settings" && n.id === connection.id) heard++;
    });
    onTestFinished(stop);
    for (const times of [1, 2]) {
      await callFailed(hub, call(a.given, connection), { ...down, sure: true });
      await expect.poll(() => heard).toBe(times);
      await hub.db.update(breaker).set({ until: sql`now() - interval '1 second'` });
    }
  });

  test("a turn that the provider ended is not put on a hub that was away before it", async () => {
    const connection = await connect();
    const row = await start();
    const a = await run();
    const refused = { cause: "provider", text: "The key was refused." } as const;
    await callFailed(hub, call(a.given, connection), refused);
    await a.release({ cause: "hub", reason: "The hub was away." });
    expect((await status(row.id)).wait).toMatchObject({ on: "provider", text: refused.text });
  });

  test("a call that works again leaves the failure to the agent", async () => {
    const connection = await connect();
    const row = await start();
    const a = await run();
    await callFailed(hub, call(a.given, connection), down);
    const found = eq(modelConnection.id, connection.id);
    await hub.db.update(modelConnection).set({ problem: "The key was refused." }).where(found);
    await callWorked(hub, call(a.given, connection));
    expect(await hub.db.select().from(modelConnection).where(found)).toMatchObject([
      { problem: null },
    ]);
    await a.end("failed", "I give up.");
    expect(await status(row.id)).toMatchObject({ state: "failed", cause: "agent" });
  });

  test("what a helper's provider does says nothing about the agent's own", async () => {
    const connection = await connect();
    const helper = { id: `helper-${connection.id}`, name: "Other server" };
    const row = await start();
    const a = await run();
    const own = call(a.given, connection);
    const other = call(a.given, helper);
    await callFailed(hub, other, down);
    expect((await status(row.id)).wait).toBeNull();
    await callFailed(hub, own, down);
    await callWorked(hub, other);
    expect((await status(row.id)).wait).toMatchObject({ connectionId: connection.id });
  });

  test("a token its vendor refuses is known to everyone who would use it, until it works", async () => {
    const { id } = await connect();
    const secretId = await storeSecret(hub.db, hub.config, org.organizationId, MODEL_SECRET, "x");
    await hub.db
      .update(modelConnection)
      .set({ provider: "tool-token", codingTool: "codex", wires: [], models: [], secretId })
      .where(eq(modelConnection.id, id));
    await hub.db
      .update(agent)
      .set({ model: null, codingTool: "codex" })
      .where(eq(agent.id, org.agentId));
    await hub.db.execute(
      sql`update machine set machine = jsonb_set(machine, '{harnesses}', '[{"id":"codex","version":"1"}]')`,
    );
    const offered = async () =>
      (await listAgents(hub, org.owner)).find((a) => a.id === org.agentId)!.wait;
    const refused = { message: "The sign-in was refused.", signInRefused: true };

    const row = await start();
    const a = await run();
    expect(await offered()).toBeNull();
    await a.say("error", refused);
    expect(await offered()).toMatchObject({ on: "provider", connectionId: id });
    await a.end("failed", refused.message);
    expect(await status(row.id)).toMatchObject({ state: "queued", wait: { on: "provider" } });

    // One tries again, and this time it is taken.
    await hub.db.update(breaker).set({ until: sql`now() - interval '1 second'` });
    await skipWait(row.id);
    await (await run()).end("completed");
    expect(await offered()).toBeNull();
  });

  test("a repository nothing needs any more is not called down for ever", async () => {
    await hub.db.update(project).set({ connectionId: null }).where(eq(project.id, org.project.id));
    const service = {
      organizationId: org.organizationId,
      kind: "host",
      key: org.project.id,
    } as const;
    await reportFailure(hub.db, hub.config, service, { cause: "host", text: "Away." });
    const lines = async () => (await attention(hub, org.owner)).outages;
    expect(await lines()).toMatchObject([{ kind: "repository", text: "Away." }]);
    await hub.db.update(breaker).set({ until: sql`now() - interval '1 hour'` });
    expect(await lines()).toEqual([]);
  });

  test("another organization's jobs never notice", async () => {
    const connection = await connect();
    await start();
    const a = await run();
    for (let i = 0; i < 3; i++) await callFailed(hub, call(a.given, connection), down);
    const other = await addOrganization(hub);
    const theirs = (await addNode(hub, other.owner, other.poolId)).node;
    await startJob(hub, other.owner, { projectId: other.project.id, title: "x", task: "x" });
    expect(await claim(hub, theirs)).not.toBeNull();
  });
});

describe("waiting for a person", () => {
  test("a wait gives way to a queued job after a moment, and only as many waits as jobs", async () => {
    const waits: Given[] = [];
    for (const by of [first, second]) {
      by.machine = { ...by.machine, slots: 1 };
      await hub.db.update(node).set({ machine: by.machine }).where(eq(node.id, by.id));
      await start();
      const a = await run(by);
      await a.ask("question", "Which?");
      waits.push(a.given);
    }
    const parks = async () =>
      Promise.all(
        [first, second].map(async (by, i) => {
          const answer = await heartbeat(hub, by, {
            machine: by.machine,
            attempts: [waits[i]!],
            lastError: null,
          });
          return !!answer.attempts[0]!.park;
        }),
      );
    const waited = (given: Given, ago: string) =>
      hub.db
        .update(job)
        .set({ stateSince: sql`now() - ${ago}::interval` })
        .where(eq(job.id, given.job.id));
    await waited(waits[0]!, "1 minute");
    await waited(waits[1]!, "2 minutes");
    expect(await parks()).toEqual([false, false]);
    await start();
    expect(await parks()).toEqual([false, true]);
    // The one that is being saved keeps its turn: nobody else goes for the same job.
    expect(await parks()).toEqual([false, true]);
    await start();
    expect(await parks()).toEqual([true, true]);
    // Whoever asked just now may get the answer before the agent is gone.
    await waited(waits[1]!, "1 second");
    expect(await parks()).toEqual([true, false]);
  });

  test("answers go before older work for another agent", async () => {
    const agentId = "other";
    await hub.db.insert(agent).values({
      id: agentId,
      organizationId: org.organizationId,
      name: "Other",
      codingTool: "claude",
      runtimeMode: "auto-accept-edits",
    });
    const old = await start({ agentId });
    await holdJob(hub, org.owner, old.id);
    const row = await start();
    const a = await run();
    await a.ask("question", "Which?");
    await a.release({ parked: true });
    await resumeJob(hub, org.owner, old.id);
    await answerRequest(hub, org.owner, (await question(row.id)).id, {
      decision: "answer",
      text: "Both",
    });
    expect((await claim(hub, first))?.job.id).toBe(row.id);
  });

  test("a parked job keeps its question, gives its slot back and goes on anywhere with the answer", async () => {
    const row = await start();
    const a = await run();
    await a.save(2);
    await a.ask("question", "Cents or euros?");
    await a.release({ parked: true });
    expect(await status(row.id)).toMatchObject({ state: "waiting", openRequests: 1 });
    expect((await question(row.id)).title).toBe("Cents or euros?");
    await hub.db
      .update(project)
      .set({ policy: sql`jsonb_set(${project.policy}, '{maxConcurrentJobs}', '1')` })
      .where(eq(project.id, org.project.id));
    const other = await start();
    const b = await run(second);
    expect(b.given.job.id).toBe(other.id);
    await b.end("completed");

    await answerRequest(hub, org.owner, (await question(row.id)).id, {
      decision: "answer",
      text: "Cents",
    });
    const again = (await claim(hub, second))!;
    expect(again.repository.resumeRef).toContain(row.id);
    for (const text of [again.job.prompt, again.job.continuation!]) {
      expect(text).toContain("Cents or euros?");
      expect(text).toContain("Cents");
    }
  });

  test.each([false, true])(
    "after a lost machine, only an unacknowledged answer carries (acked %s)",
    async (acked) => {
      const row = await start();
      const a = await run();
      await a.ask("permission", "npm test");
      await answerRequest(hub, org.owner, (await question(row.id)).id, { decision: "approve" });
      if (acked) await a.inputs(1);
      await lose(a.given);
      await skipWait(row.id);
      const b = await run(second);
      await b.ask("permission", "npm test");
      expect((await status(row.id)).openRequests).toBe(acked ? 1 : 0);
      if (!acked)
        expect((await b.inputs()).at(-1)).toMatchObject({ kind: "answer", decision: "approve" });
    },
  );

  test("a permission given while no agent was there covers the same request once, and no other", async () => {
    const row = await start();
    const a = await run();
    await a.ask("permission", "make deploy");
    await a.release({ parked: true });
    await answerRequest(hub, org.owner, (await question(row.id)).id, { decision: "approve" });
    const b = await run();
    await b.ask("permission", "make destroy");
    expect((await status(row.id)).openRequests).toBe(1);
    await answerRequest(hub, org.owner, (await question(row.id)).id, { decision: "deny" });
    await b.ask("permission", "make deploy");
    expect(await status(row.id)).toMatchObject({ state: "running", openRequests: 0 });
    expect((await b.inputs()).at(-1)).toMatchObject({ kind: "answer", decision: "approve" });
    await b.ask("permission", "make deploy");
    expect((await status(row.id)).openRequests).toBe(1);
  });

  test("a permission of someone who may no longer give it is asked again", async () => {
    const mia = await addMember(hub, org.organizationId, "admin", "Mia");
    const row = await start();
    const a = await run();
    await a.ask("permission", "make deploy");
    await a.release({ parked: true });
    await answerRequest(hub, mia, (await question(row.id)).id, { decision: "approve" });
    await hub.db.delete(member).where(eq(member.userId, mia.userId));
    await (await run()).ask("permission", "make deploy");
    expect((await status(row.id)).openRequests).toBe(1);
  });

  test("an answer that crosses the parking is not lost", async () => {
    const row = await start();
    const a = await run();
    await a.ask("question", "Which?");
    await answerRequest(hub, org.owner, (await question(row.id)).id, {
      decision: "answer",
      text: "Both",
    });
    await a.release({ parked: true });
    expect((await claim(hub, first))!.job.continuation).toContain("Both");
  });

  test("losing the machine of a job that waits runs no agent", async () => {
    const row = await start({ interactive: true });
    const a = await run();
    await a.idle();
    await lose(a.given);
    expect((await status(row.id)).state).toBe("waiting");
    expect(await claim(hub, second)).toBeNull();
    await messageJob(hub, org.owner, row.id, "Go on.");
    expect((await claim(hub, second))!.job.continuation).toContain("Go on.");
  });

  test("finishing a parked job publishes it", async () => {
    const row = await start({ interactive: true });
    const a = await run();
    await a.save(2);
    await a.idle();
    await a.release({ parked: true });
    await finishJob(hub, org.owner, row.id);
    expect((await claim(hub, first))!.job.publishOnly).toBe(true);
  });

  test("the time limit does not run meanwhile", async () => {
    const row = await start();
    const a = await run();
    await a.ask("question", "Which?");
    await hub.db
      .update(attempt)
      .set({
        clockStoppedAt: sql`now() - interval '10 hours'`,
        deadline: sql`now() - interval '9 hours'`,
      })
      .where(eq(attempt.id, a.given.attemptId));
    expect(await beat(first, a.given)).toEqual([true]);
    await answerRequest(hub, org.owner, (await question(row.id)).id, {
      decision: "answer",
      text: "x",
    });
    const [now] = await hub.db.select().from(attempt).where(eq(attempt.id, a.given.attemptId));
    expect(now!.deadline.getTime() - Date.now()).toBeGreaterThan(50 * 60_000);
  });
});

describe("speaking to a running job", () => {
  test("cancel stops the agent before a held message, and retry gets it once", async () => {
    const row = await start();
    const a = await run();
    await a.ask("question", "Proceed?");
    await messageJob(hub, org.owner, row.id, "Use cents");
    await cancelJob(hub, org.owner, row.id);
    expect((await a.inputs())[0]).toMatchObject({ kind: "stop" });
    await a.release({});
    await retryJob(hub, org.owner, row.id);
    const next = await run(second);
    expect(next.given.job.continuation!.split("Use cents")).toHaveLength(2);
    expect(await next.inputs()).toEqual([]);
  });
  test("a lost node cannot wake the job on just one of two answers", async () => {
    const row = await start();
    const a = await run();
    await a.ask("question", "Which?");
    await a.ask("permission", "npm test");
    await messageJob(hub, org.owner, row.id, "Also the ledger.");
    const requests = await listRequests(hub, org.owner, { jobId: row.id, open: true });
    await answerRequest(hub, org.owner, requests.find((r) => r.kind === "permission")!.id, {
      decision: "approve",
    });
    await lose(a.given);
    expect(await claim(hub, second)).toBeNull();
    const pending = await question(row.id);
    await Promise.all([
      answerRequest(hub, org.owner, pending.id, {
        decision: "answer",
        text: "Both",
      }),
      messageJob(hub, org.owner, row.id, "And refunds."),
    ]);
    const next = await run(second);
    for (const text of ["Also the ledger.", "And refunds."])
      expect(next.given.job.continuation!.split(text)).toHaveLength(2);
    expect(await next.inputs()).toEqual([]);
  });

  test("interrupt reaches a live agent before held messages", async () => {
    const row = await start();
    const a = await run();
    await a.ask("permission", "npm test");
    await messageJob(hub, org.owner, row.id, "Next");
    await interruptJob(hub, org.owner, row.id);
    expect(await a.inputs()).toMatchObject([
      { kind: "interrupt" },
      { kind: "message", text: "Next" },
    ]);
  });

  test("a retry without a message repeats only once even after another failure", async () => {
    const row = await start();
    await (await run()).end("failed", "First");
    await retryJob(hub, org.owner, row.id, {}, "key");
    await (await run()).end("failed", "Second");
    await retryJob(hub, org.owner, row.id, {}, "key");
    expect(await claim(hub, first)).toBeNull();
  });
  test("what Try again already said is not said again by Send", async () => {
    const row = await start();
    await (await run()).end("failed", "I give up.");
    const said = { message: "Use cents." };
    // Its answer was lost, so the same words are sent once more, first as they were.
    await retryJob(hub, org.owner, row.id, said, "one");
    await retryJob(hub, org.owner, row.id, said, "one");
    await messageJob(hub, org.owner, row.id, said.message, "one");
    const { prompt, continuation } = (await claim(hub, first))!.job;
    expect((continuation ?? prompt).split(said.message)).toHaveLength(2);
  });

  test.each(["permission", "question"] as const)(
    "a message leaves an open %s open and reaches the agent after the answer",
    async (kind) => {
      const row = await start();
      const a = await run();
      await a.ask(kind, "npm test");
      await a.ask(kind, "npm run lint");
      expect(await messageJob(hub, org.owner, row.id, "Also the ledger.")).toBe(true);
      expect(await a.inputs()).toEqual([]);
      const decision = kind === "question" ? "answer" : "approve";
      const [one, two] = await listRequests(hub, org.owner, { jobId: row.id, open: true });
      const answer = { decision, text: "Yes" } as const;
      await answerRequest(hub, org.owner, one!.id, answer);
      const [first] = await a.inputs();
      expect(await a.inputs(first!.seq)).toEqual([]);
      expect(await status(row.id)).toMatchObject({ state: "waiting", openRequests: 1 });
      await answerRequest(hub, org.owner, two!.id, answer);
      expect(await a.inputs(first!.seq)).toMatchObject([
        { kind: "answer", decision },
        { kind: "message", text: "Also the ledger." },
      ]);
      expect((await status(row.id)).state).toBe("running");
    },
  );

  test("a message does not wake a parked job that asked something, and is there with the answer", async () => {
    const row = await start();
    const a = await run();
    await a.ask("question", "Which?");
    await messageJob(hub, org.owner, row.id, "Before it was parked.");
    await a.release({ parked: true });
    await messageJob(hub, org.owner, row.id, "And after.");
    expect(await status(row.id)).toMatchObject({ state: "waiting", openRequests: 1 });
    expect(await claim(hub, second)).toBeNull();
    await answerRequest(hub, org.owner, (await question(row.id)).id, {
      decision: "answer",
      text: "Both",
    });
    const { continuation } = (await claim(hub, first))!.job;
    for (const said of ["Both", "Before it was parked.", "And after."])
      expect(continuation).toContain(said);
  });

  test("what was said reaches the agent too when it stops asking", async () => {
    const row = await start();
    const a = await run();
    await a.ask("question", "Which?");
    await messageJob(hub, org.owner, row.id, "Never mind.");
    await a.say("request_withdrawn", { requestId: "r1" });
    expect(await a.inputs()).toMatchObject([{ kind: "message", text: "Never mind." }]);
    expect((await a.inputs()).length).toBe(1);
  });

  test("a parked job that is interrupted goes on with what was said meanwhile", async () => {
    const row = await start();
    const a = await run();
    await a.ask("question", "Which?");
    await a.release({ parked: true });
    await messageJob(hub, org.owner, row.id, "Leave that, fix the tests.");
    await interruptJob(hub, org.owner, row.id);
    expect((await claim(hub, first))!.job.continuation).toContain("Leave that");
  });

  test("an answer the engine refused opens its question again", async () => {
    const row = await start();
    const a = await run();
    await a.ask("question", "Which?");
    await answerRequest(hub, org.owner, (await question(row.id)).id, {
      decision: "answer",
      text: "The second.",
    });
    const [input] = await a.inputs();
    await a.say("undelivered", { input: input!.seq, message: "Closed." });
    expect(await status(row.id)).toMatchObject({ state: "waiting", openRequests: 1 });
  });

  test("an interrupted job waits for a message whatever it was started as, and the log names who did it", async () => {
    const row = await start();
    const a = await run();
    await a.ask("question", "Which?");
    await interruptJob(hub, org.owner, row.id);
    expect((await a.inputs())[0]).toMatchObject({ kind: "interrupt" });
    await a.idle();
    expect(await status(row.id)).toMatchObject({ state: "waiting", openRequests: 0 });
  });

  test("any job can be kept open and closed again", async () => {
    const row = await start();
    const a = await run();
    await keepJobOpen(hub, org.owner, row.id, true);
    expect(await a.inputs()).toMatchObject([{ kind: "keep_open", open: true }]);
    await a.idle();
    await a.release({ parked: true });
    await keepJobOpen(hub, org.owner, row.id, false);
    expect((await status(row.id)).state).toBe("queued");
  });
});

describe("a hub or a node that was away", () => {
  test("silence is no loss while no hub could be reached, and for one lease after", async () => {
    await start();
    const a = await run();
    await keepPresence(hub);
    await hub.db.delete(workerPass).where(eq(workerPass.id, "hub-back"));
    await hub.db.update(workerPass).set({ at: sql`now() - interval '10 minutes'` });
    await silence(a.given, "9 minutes");
    expect(await recoverLost(hub)).toBe(0);
    await keepPresence(hub);
    expect(await recoverLost(hub)).toBe(0);
    expect(await beat(first, a.given)).toEqual([true]);
    await silence(a.given);
    await hub.db
      .update(workerPass)
      .set({ at: sql`now()` })
      .where(eq(workerPass.id, "hub"));
    await hub.db
      .update(workerPass)
      .set({ at: sql`now() - interval '1 hour'` })
      .where(eq(workerPass.id, "hub-back"));
    expect(await recoverLost(hub)).toBe(1);
  });

  test("machines are offline on Work only when the hub was there to hear them", async () => {
    await keepPresence(hub);
    await hub.db
      .update(node)
      .set({ lastSeenAt: sql`now() - interval '10 minutes'` })
      .where(eq(node.id, first.id));
    const lines = async () => (await attention(hub, org.owner)).outages!.map((o) => o.name);
    expect(await lines()).toEqual([]);
    await hub.db.update(workerPass).set({ at: sql`now() - interval '10 minutes'` });
    await hub.db
      .update(workerPass)
      .set({ at: sql`now()` })
      .where(eq(workerPass.id, "hub"));
    expect(await lines()).toEqual([first.name]);
  });

  test("the log says once that a machine went silent, and that it is back", async () => {
    const said: string[] = [];
    for (const level of ["info", "warn"] as const)
      vi.spyOn(console, level).mockImplementation((line: string) => {
        const { message, organizationId, machine } = JSON.parse(line);
        if (organizationId === org.organizationId) said.push(`${message} ${machine}`);
      });
    onTestFinished(() => void vi.restoreAllMocks());
    const quiet = (seconds: number) =>
      hub.db
        .update(node)
        .set({ lastSeenAt: sql`now() - make_interval(secs => ${seconds})` })
        .where(eq(node.id, first.id));
    const seen = async () =>
      (await hub.db.select().from(node).where(eq(node.id, first.id)))[0]! as NodeRow;
    await recoverLost(hub);
    await hub.db.update(workerPass).set({ at: sql`now() - interval '20 seconds'` });
    await quiet(ONLINE_SECONDS + 10);
    // While the hub was away nobody was lost, and what happened then is still found afterwards.
    await hub.db.insert(workerPass).values({ id: "hub-back" });
    await recoverLost(hub);
    expect(said).toEqual([]);
    await hub.db.delete(workerPass).where(eq(workerPass.id, "hub-back"));
    await recoverLost(hub);
    await recoverLost(hub);
    expect(said).toEqual(["Machine lost node-1"]);
    await beat(await seen());
    await beat(await seen());
    expect(said).toEqual(["Machine lost node-1", "Machine back node-1"]);
    const outages = async () => (await readBand(hub, org.owner, { hours: 24 })).outages;
    expect(await outages()).toMatchObject([{ machineId: first.id, to: null }]);
    await recoverLost(hub);
    await recoverLost(hub);
    const [over, ...more] = await outages();
    expect(more).toEqual([]);
    expect(Date.parse(over!.to!)).toBeGreaterThan(Date.parse(over!.from));
    expect(
      (await readBand(hub, (await addOrganization(hub)).owner, { hours: 24 })).outages,
    ).toEqual([]);
  });

  test("a node declared lost has its attempt again while nobody else began", async () => {
    const row = await start();
    const a = await run();
    await lose(a.given);
    expect(await beat(first, a.given)).toEqual([true]);
    expect(await status(row.id)).toMatchObject({ state: "running", generation: 1 });
    await a.end("completed");

    const next = await start();
    const b = await run();
    await lose(b.given);
    await skipWait(next.id);
    expect(await claim(hub, second)).not.toBeNull();
    expect(await beat(first, b.given)).toEqual([false]);
  });

  test("an answer given before a loss that did not last allows nothing twice", async () => {
    const row = await start();
    const a = await run();
    await a.ask("permission", "make deploy");
    await answerRequest(hub, org.owner, (await question(row.id)).id, { decision: "approve" });
    await lose(a.given);
    expect(await beat(first, a.given)).toEqual([true]);
    expect((await a.inputs()).at(-1)).toMatchObject({ kind: "answer", decision: "approve" });
    await a.ask("permission", "make deploy");
    expect((await status(row.id)).openRequests).toBe(1);
  });

  test("a quarantined node gets nothing back", async () => {
    await start();
    const a = await run();
    await setNode(hub, org.owner, first.id, "quarantine");
    expect(await beat({ ...first, state: "quarantined" }, a.given)).toEqual([false]);
  });

  test("a node that comes back after an emergency stop gets nothing back until it is undone", async () => {
    const row = await start();
    const a = await run();
    await lose(a.given);
    await emergencyStop(hub, org.owner);
    expect(await beat(first, a.given)).toEqual([false]);
    expect((await status(row.id)).state).toBe("queued");
    await resumeEverything(hub, org.owner);
    expect(await beat(first, a.given)).toEqual([true]);
  });

  test("a job someone started again is not taken over by the attempt that was lost", async () => {
    const row = await start();
    const a = await run();
    await lose(a.given);
    await holdJob(hub, org.owner, row.id);
    await resumeJob(hub, org.owner, row.id);
    expect(await beat(first, a.given)).toEqual([false]);
    expect(await claim(hub, second)).not.toBeNull();
  });

  test("a claim whose answer got lost goes to another node soon", async () => {
    const row = await start();
    const given = (await claim(hub, first))!;
    expect(await beat(first)).toEqual([]);
    expect((await status(row.id)).state).toBe("assigned");
    await hub.db
      .update(attempt)
      .set({
        createdAt: sql`now() - interval '40 seconds'`,
        leaseExpiresAt: sql`now() + interval '50 seconds'`,
      })
      .where(eq(attempt.id, given.attemptId));
    await beat(first);
    expect(await claim(hub, second)).not.toBeNull();
  });
});

describe("stopping", () => {
  test("a canceled job's work is still saved, and nothing else its node says counts", async () => {
    const row = await start();
    const a = await run();
    await cancelJob(hub, org.owner, row.id);
    expect((await a.inputs()).at(-1)).toMatchObject({ kind: "stop" });
    await a.save(4);
    await a.ask("question", "Really?");
    await a.release({ reason: "Stopped." });
    expect(await status(row.id)).toMatchObject({ state: "canceled", openRequests: 0 });
    await retryJob(hub, org.owner, row.id);
    expect((await claim(hub, first))!.repository.resumeRef).toMatch(/\/4$/);
  });

  test("the emergency stop is undone exactly", async () => {
    const running = await start();
    const asking = await start();
    const [a, b] = [await run(), await run()];
    await b.ask("question", "Which?");
    const held = await start();
    await holdJob(hub, org.owner, held.id);
    expect(await emergencyStop(hub, org.owner)).toEqual({ projects: 1, jobs: 2 });
    expect(await claim(hub, second)).toBeNull();
    await a.save(5);
    await a.release({});
    await b.release({});
    expect((await status(running.id)).state).toBe("held");
    expect(await status(asking.id)).toMatchObject({ state: "waiting", openRequests: 1 });
    expect(await readStop(hub, org.owner)).toMatchObject({ projects: 1, jobs: 1 });
    expect(await resumeEverything(hub, org.owner)).toEqual({ projects: 1, jobs: 1 });
    expect(await readStop(hub, org.owner)).toBeNull();
    expect((await status(held.id)).state).toBe("held");
    expect((await claim(hub, second))!.job.id).toBe(running.id);
  });

  test("resuming the work of someone who left takes it over", async () => {
    const mia = await addMember(hub, org.organizationId, "admin", "Mia");
    const { job: row } = await startJob(hub, mia, {
      projectId: org.project.id,
      title: "x",
      task: "x",
    });
    await hub.db.delete(member).where(eq(member.userId, mia.userId));
    expect(await claim(hub, first)).toBeNull();
    expect((await status(row.id)).state).toBe("held");
    await resumeJob(hub, org.owner, row.id);
    expect(await status(row.id)).toMatchObject({ requestedBy: { id: org.owner.userId } });
    expect(await claim(hub, first)).not.toBeNull();
  });
});

test("a project maintainer can retry a bare repository without announcing recovery before a successful probe", async () => {
  const row = await start();
  await (await run()).release({ cause: "host", reason: "fatal: private git output" });
  await start();
  expect(await claim(hub, first)).toBeNull();
  expect((await status(row.id)).wait?.text).not.toContain("fatal:");
  const { retryRepository } = await import("./projects.ts");
  const viewer = await addMember(hub, org.organizationId, "viewer");
  await expect(retryRepository(hub, viewer, org.project.id)).rejects.toMatchObject({
    kind: "forbidden",
  });
  await retryRepository(hub, org.owner, org.project.id);
  expect((await attention(hub, org.owner)).outages).toMatchObject([{ kind: "repository" }]);
  expect(await claim(hub, first)).not.toBeNull();
  expect(await claim(hub, second)).toBeNull();
});
