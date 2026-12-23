import {
  eventsRequest,
  finishRequest,
  heartbeatRequest,
  releaseRequest,
} from "@lictory/shift-contracts/node-protocol";
import { eq, sql } from "drizzle-orm";
import { beforeEach, expect, test } from "vitest";
import { attempt, job, project } from "../db/schema.ts";
import { addShop, recordsOf, type Shop, addModel } from "../gateway/test/attempt.ts";
import { addMember, openWorld } from "../test/world.ts";
import { createBudget } from "./budgets.ts";
import { runNext, answerRequest, followUpJob, messageJob, startJob } from "./jobs.ts";
import {
  appendEvents,
  claim,
  finished,
  heartbeat,
  readInputs,
  released,
  started,
} from "./leases.ts";
import { listRequests } from "./views.ts";

const { hub } = await openWorld();
let shop: Shop;
beforeEach(async () => {
  shop = await addShop(hub);
});
const queue = async (agentId = shop.agentId) =>
  (
    await startJob(hub, shop.owner, {
      projectId: shop.project.id,
      title: "Test",
      task: "Test",
      agentId,
    })
  ).job;
test("Run next moves a queued job ahead until it starts, and can be undone", async () => {
  const a = await queue(),
    b = await queue(),
    c = await queue();
  await runNext(hub, shop.owner, b.id, true);
  await runNext(hub, shop.owner, b.id, false);
  await runNext(hub, shop.owner, c.id, true);
  expect((await claim(hub, shop.node))!.job.id).toBe(c.id);
  await expect(runNext(hub, shop.owner, c.id, true)).rejects.toThrow();
  const rows = await hub.db
    .select()
    .from(job)
    .where(eq(job.organizationId, shop.owner.organizationId));
  expect(rows.filter((j) => [a.id, b.id, c.id].includes(j.id) && j.runNext)).toHaveLength(0);
});
const take = async () => {
  const given = (await claim(hub, shop.node))!;
  await started(hub, shop.node, given.attemptId, {
    leaseToken: given.leaseToken,
    baseSha: "a".repeat(40),
  });
  return given;
};
const run = async (agentId?: string) => {
  await queue(agentId);
  return take();
};
const finish = (a: Awaited<ReturnType<typeof take>>) =>
  finished(hub, shop.node, a.attemptId, {
    leaseToken: a.leaseToken,
    lastSeq: 0,
    outcome: "completed",
    pushed: null,
    usage: null,
    summary: null,
    error: null,
  });

test("after the hub was away a node writes nothing until its heartbeat holds the attempt again", async () => {
  const given = await run();
  await hub.db
    .update(attempt)
    .set({ leaseExpiresAt: sql`clock_timestamp() - interval '1 second'` })
    .where(eq(attempt.id, given.attemptId));
  await expect(finish(given)).rejects.toMatchObject({ kind: "unavailable" });
  expect(
    (
      await heartbeat(hub, shop.node, {
        machine: shop.node.machine,
        attempts: [given],
        lastError: null,
      })
    ).attempts[0]!.held,
  ).toBe(true);
  await finish(given);
});

test("a delayed cumulative usage report cannot refund a newer report", async () => {
  const a = await run();
  for (const n of [12, 25, 12])
    await appendEvents(hub, shop.node, a.attemptId, {
      leaseToken: a.leaseToken,
      events: [],
      usage: { inputTokens: n, cachedInputTokens: 0, outputTokens: n },
    });
  expect(await recordsOf(hub, a.job.id)).toMatchObject([{ inputTokens: 25, outputTokens: 25 }]);
});

test("a follow-up survives losing the machine", async () => {
  const a = await run();
  await finish(a);
  await followUpJob(hub, shop.owner, a.job.id, "Include exchange rates");
  const b = await take();
  await released(hub, shop.node, b.attemptId, {
    leaseToken: b.leaseToken,
    lastSeq: 0,
    reason: "restart",
  });
  await hub.db.update(job).set({ notBefore: null }).where(eq(job.id, a.job.id));
  expect((await take()).job.prompt).toContain("Include exchange rates");
});

test("the claim cursor covers only messages delivered in full", async () => {
  const row = await queue();
  await messageJob(hub, shop.owner, row.id, "x".repeat(30_000) + " end of instruction");
  const a = await take();
  const { inputs } = await readInputs(hub, shop.node, a.attemptId, a.leaseToken, a.inputCursor);
  expect((a.job.prompt + JSON.stringify(inputs)).includes("end of instruction")).toBe(true);
});

test("a colleague cannot supply instructions as answers on a personal subscription", async () => {
  const { agentId } = await addModel(hub, shop, "https://example.test", {
    connection: { credentialKind: "person" },
  });
  const a = await run(agentId);
  await appendEvents(hub, shop.node, a.attemptId, {
    leaseToken: a.leaseToken,
    events: [
      {
        seq: 1,
        type: "request",
        at: new Date().toISOString(),
        data: { requestId: "q", kind: "question", title: "Next?" },
      },
    ],
  });
  const [request] = await listRequests(hub, shop.owner, { open: true });
  const other = await addMember(hub, shop.organizationId, "admin");
  await expect(
    answerRequest(hub, other, request!.id, { decision: "answer", text: "More work" }),
  ).rejects.toMatchObject({ kind: "conflict" });
  await answerRequest(hub, shop.owner, request!.id, { decision: "answer", text: "Done" });
});

test("the first twenty unpriced jobs cannot starve a priced job", async () => {
  const { agentId } = await addModel(hub, shop, "https://example.test");
  await hub.db
    .update(project)
    .set({ defaultAgentId: agentId })
    .where(eq(project.id, shop.project.id));
  for (let i = 0; i < 20; i++) await queue();
  await createBudget(hub, shop.owner, {
    projectId: shop.project.id,
    period: "day",
    limitMicroUsd: 1000,
    limitTokens: null,
  });
  await expect(queue()).rejects.toMatchObject({ kind: "invalid" });
  const next = await queue(agentId);
  expect((await claim(hub, shop.node))?.job.id).toBe(next.id);
});

test("a claim racing an emergency pause rechecks the locked project", async () => {
  await queue();
  let pending!: ReturnType<typeof claim>;
  await hub.db.transaction(async (tx) => {
    await tx.update(project).set({ pausedAt: new Date() }).where(eq(project.id, shop.project.id));
    pending = claim(hub, shop.node);
    for (let i = 0; i < 100; i++) {
      const rows = await tx.execute(
        sql`select pid from pg_stat_get_activity(null) where datid=(select oid from pg_database where datname=current_database()) and pg_backend_pid()=any(pg_blocking_pids(pid))`,
      );
      if (rows.length) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  });
  expect((await pending)?.job.id).toBeUndefined();
});

test("usage totals include all models beyond the first thousand groups", async () => {
  const a = await run();
  await hub.db
    .execute(sql`insert into usage_record (id, organization_id,project_id,job_id,attempt_id,model,source,input_tokens,cached_input_tokens,output_tokens)
    select 'call-'||i,${shop.organizationId},${shop.project.id},${a.job.id},${a.attemptId},'model-'||i,'gateway',1,0,1 from generate_series(1,1001) i`);
  const { readUsage } = await import("./usage.ts");
  const report = await readUsage(hub, shop.owner, { group: "model" });
  expect(report.total.calls).toBe(1001);
});

test("a coding tool crossing UTC midnight reports only the new tokens today", async () => {
  const a = await run();
  const report = (n: number) =>
    appendEvents(hub, shop.node, a.attemptId, {
      leaseToken: a.leaseToken,
      events: [],
      usage: { inputTokens: n, cachedInputTokens: 0, outputTokens: 0 },
    });
  await report(10);
  await hub.db.execute(
    sql`update usage_record set created_at=created_at-interval '24 hours' where job_id=${a.job.id}`,
  );
  await report(15);
  await report(15);
  const { readUsage } = await import("./usage.ts");
  expect((await readUsage(hub, shop.owner)).groups.map((g) => g.inputTokens)).toEqual([10, 5]);
});

test("preparation stops the deadline until the first turn", async () => {
  const a = await run();
  const phase = async (seq: number, phase: string) =>
    appendEvents(
      hub,
      shop.node,
      a.attemptId,
      eventsRequest.parse({
        leaseToken: a.leaseToken,
        events: [{ seq, type: "status", at: new Date().toISOString(), data: { phase } }],
      }),
    );
  await phase(1, "preparing");
  const [before] = await hub.db.select().from(attempt).where(eq(attempt.id, a.attemptId));
  expect(before!.clockStoppedAt).not.toBeNull();
  await phase(2, "working");
  const [after] = await hub.db.select().from(attempt).where(eq(attempt.id, a.attemptId));
  expect(after!.clockStoppedAt).toBeNull();
  expect(after!.deadline.getTime()).toBeGreaterThan(before!.deadline.getTime());
});

test("a stalled node cannot keep an attempt past its deadline by renewing", async () => {
  const given = await run();
  await hub.db
    .update(attempt)
    .set({ deadline: sql`clock_timestamp()-interval '10 minutes'` })
    .where(eq(attempt.id, given.attemptId));
  expect(
    (
      await heartbeat(hub, shop.node, {
        machine: shop.node.machine,
        attempts: [given],
        lastError: null,
      })
    ).attempts[0]!.held,
  ).toBe(false);
});

test("a heartbeat queued on a locked attempt cannot revive one another node has", async () => {
  const given = await run();
  await hub.db
    .update(attempt)
    .set({ leaseExpiresAt: sql`clock_timestamp()+interval '100 milliseconds'` })
    .where(eq(attempt.id, given.attemptId));
  let pending!: ReturnType<typeof heartbeat>;
  await hub.db.transaction(async (tx) => {
    await tx.select().from(attempt).where(eq(attempt.id, given.attemptId)).for("update");
    pending = heartbeat(hub, shop.node, {
      machine: shop.node.machine,
      attempts: [given],
      lastError: null,
    });
    await tx.update(attempt).set({ state: "lost" }).where(eq(attempt.id, given.attemptId));
    await tx.update(job).set({ generation: 2 }).where(eq(job.id, given.job.id));
    await tx.execute(sql`select pg_sleep(0.2)`);
  });
  expect((await pending).attempts[0]!.held).toBe(false);
});

test("text the database cannot hold costs neither the node nor the job", async () => {
  const odd = "a\0b\ud83d";
  const beat = heartbeatRequest.parse({
    machine: shop.node.machine,
    attempts: [],
    lastError: { message: odd, at: new Date().toISOString() },
  });
  await heartbeat(hub, shop.node, beat);
  const a = await run();
  const lease = { leaseToken: a.leaseToken };
  const at = new Date().toISOString();
  const said = { seq: 1, type: "tool", at, data: { itemId: "1", name: odd, status: "running" } };
  await appendEvents(
    hub,
    shop.node,
    a.attemptId,
    eventsRequest.parse({ ...lease, events: [said] }),
  );
  await finished(
    hub,
    shop.node,
    a.attemptId,
    finishRequest.parse({
      ...lease,
      outcome: "failed",
      summary: odd,
      error: odd,
      pushed: null,
      lastSeq: 1,
      usage: null,
    }),
  );
  const b = await run();
  await released(
    hub,
    shop.node,
    b.attemptId,
    releaseRequest.parse({ leaseToken: b.leaseToken, reason: odd, lastSeq: 0 }),
  );
});

test("a job at its time limit still has a moment to save its work", async () => {
  const a = await run();
  await hub.db
    .update(attempt)
    .set({ deadline: sql`clock_timestamp() - interval '20 seconds'` })
    .where(eq(attempt.id, a.attemptId));
  const beat = { machine: shop.node.machine, attempts: [a], lastError: null };
  expect((await heartbeat(hub, shop.node, beat)).attempts[0]!.held).toBe(true);
});
