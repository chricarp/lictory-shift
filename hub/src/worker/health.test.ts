import fs from "node:fs/promises";
import type { StatsFs } from "node:fs";
import { attention } from "../domain/attention.ts";
import { readFileSync } from "node:fs";
import { expect, test, vi } from "vitest";
import { createApp } from "../app.ts";
import { addNode, addOrganization, addMember, openWorld } from "../test/world.ts";
import { deliveryPool } from "./worker.ts";
import { passed } from "./health.ts";
import { deliveries } from "../routes/deliveries.ts";
import { startJob } from "../domain/jobs.ts";
import { router, failed } from "../routes/kit.ts";
import { outbox } from "../db/schema.ts";
import type { Principal } from "../domain/access.ts";
const token = "test-only-metrics-credential";
const { app, hub, auth, sql } = await openWorld({
  SHIFT_METRICS_TOKEN: token,
  SHIFT_ROLE: "worker",
});

test("each worker needs its own recovery pass, API and gateway share the worker's pulse", async () => {
  const gateway = createApp({ ...hub, config: { ...hub.config, SHIFT_ROLE: "gateway" } }, auth);
  const other = createApp({ ...hub }, auth);
  expect((await app.request("/healthz")).status).toBe(200);
  expect((await app.request("/readyz")).status).toBe(503);
  await passed(hub);
  expect((await app.request("/readyz")).status).toBe(200);
  expect((await other.request("/readyz")).status).toBe(503);
  expect((await gateway.request("/readyz")).status).toBe(200);
  expect((await gateway.request("/api/v1/jobs")).status).toBe(404);
  // Without the scripts nobody here knows how it is saved. Where they are, the first backup is awaited.
  const awaited = () => sql`select 1 from worker_pass where id='backup-start'`;
  expect(await awaited()).toHaveLength(0);
  vi.stubEnv("NODE_EXTRA_CA_CERTS", "/etc/lictory-shift/ca.pem");
  await passed({ ...hub });
  vi.unstubAllEnvs();
  expect(await awaited()).toHaveLength(1);
  await sql`update worker_pass set at=now()-interval '31 seconds'`;
  expect((await gateway.request("/readyz")).status).toBe(503);
});

test("only organization managers can requeue a failed delivery; metrics never disclose the payload", async () => {
  const { organizationId, owner } = await addOrganization(hub);
  const by = (principal: Principal) =>
    router()
      .onError(failed)
      .use(async (c, next) => {
        c.set("principal", principal);
        c.set("hub", hub);
        await next();
      })
      .route("/", deliveries);
  await hub.db.insert(outbox).values({
    id: "one",
    organizationId,
    kind: "test",
    key: "one",
    state: "failed",
    attempts: 12,
    payload: { text: "confidential" },
    error: "confidential",
  });
  expect((await app.request("/metrics")).status).toBe(404);
  const metrics = await app.request("/metrics", { headers: { authorization: "Bearer " + token } });
  expect(metrics.status).toBe(200);
  const text = await metrics.text();
  expect(text).toContain("shift_outbox_failed 1");
  // Nobody ever made a backup here: no age that looks like one.
  expect(text).toContain("shift_backup_failed 0");
  expect(text).not.toContain("shift_backup_age_seconds");
  // Each family is described once, and every one the shipped rules ask for exists.
  const families = [...text.matchAll(/^# TYPE (\S+) \w+$/gm)].map((m) => m[1]!);
  expect(new Set(families).size).toBe(families.length);
  const rules = readFileSync(
    new URL("../../../deploy/prometheus-rules.yml", import.meta.url),
    "utf8",
  );
  const asked = new Set([...rules.matchAll(/\bshift_\w+/g)].map((m) => m[0]));
  for (const name of asked)
    if (!/^shift_(?:budget|backup_age|attempts_ended)_/.test(name))
      expect(families).toContain(name);
  expect(text).not.toContain("confidential");
  const take = async (p: Principal, step: string, id?: string) =>
    (
      await by(p).request("/deliveries/steps", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ step, id }),
      })
    ).status;
  const stranger = (await addOrganization(hub)).owner;
  expect(await take(stranger, "retry", "one")).toBe(404);
  expect(await take(stranger, "dismiss")).toBe(404);
  const member = await addMember(hub, organizationId, "member");
  expect(await take(member, "retry", "one")).toBe(403);
  expect((await by(member).request("/deliveries")).status).toBe(403);
  expect(await take(owner, "retry", "one")).toBe(200);
  expect(await take(owner, "retry", "one")).toBe(404);
  expect(await sql`select state,attempts from outbox where id='one'`).toMatchObject([
    { state: "queued", attempts: 0 },
  ]);
  await sql`update outbox set state='failed' where id='one'`;
  expect(await take(owner, "dismiss")).toBe(200);
  expect(await sql`select state from outbox where id='one'`).toMatchObject([
    { state: "dismissed" },
  ]);
  expect(await (await by(owner).request("/deliveries")).json()).toEqual({ failed: [] });
});

test("a failed delivery names its job and its reason, without secrets or private projects", async () => {
  const { organizationId, owner, project } = await addOrganization(hub);
  const admin = await addMember(hub, organizationId, "admin");
  const { job } = await startJob(hub, owner, { projectId: project.id, title: "One", task: "Run" });
  await hub.db.insert(outbox).values({
    id: "why",
    organizationId,
    kind: "change.merge",
    key: "why",
    state: "failed",
    attempts: 12,
    payload: { jobId: job.id, intent: "confidential" },
    error: "403 for https://bot:confidential@code.test/a.git",
  });
  const list = async (p: Principal) => {
    const text = await (
      await router()
        .use(async (c, next) => {
          c.set("principal", p);
          c.set("hub", hub);
          await next();
        })
        .route("/", deliveries)
        .request("/deliveries")
    ).text();
    expect(text).not.toContain("confidential");
    return JSON.parse(text).failed;
  };
  expect(await list(admin)).toMatchObject([
    { id: "why", job: { id: job.id, name: "PAY-1" }, error: expect.stringContaining("403") },
  ]);
  await sql`update project set visibility='private' where id=${project.id}`;
  expect(await list(admin)).toMatchObject([{ id: "why", job: null, project: null }]);
});

test("a machine that refuses is not ready, and runs count by how and why they ended", async () => {
  const { organizationId, owner, poolId, project } = await addOrganization(hub);
  const { node } = await addNode(hub, owner, poolId);
  await addNode(hub, owner, poolId);
  const { job } = await startJob(hub, owner, { projectId: project.id, title: "One", task: "Run" });
  await sql`update machine set refusing=true where id=${node.id}`;
  await sql`insert into attempt (id,organization_id,job_id,generation,machine_id,state,cause,reason,lease_hash,lease_expires_at,deadline,input_cursor,prompted,input_acked,ended_at)
    values ('gone',${organizationId},${job.id},1,${node.id},'lost','node','start','x',now(),now(),0,0,0,now())`;
  const text = await (
    await app.request("/metrics", { headers: { authorization: "Bearer " + token } })
  ).text();
  expect(text).toContain('shift_machines{state="ready"} 1\n');
  expect(text).toContain('shift_machines{state="refusing"} 1\n');
  expect(text).toContain('shift_attempts_ended_total{state="lost",cause="node"} 1\n');
});

test("one new job wakes only one matching claimant", async () => {
  const stop = new AbortController();
  const waiting = Array.from({ length: 10 }, () =>
    hub.bus.wait((n) => n.topic === "work", 2000, stop.signal),
  );
  await sql`select pg_notify('shift','{"organizationId":"org","topic":"work","id":"job"}')`;
  await Promise.race(waiting);
  stop.abort();
  expect((await Promise.all(waiting)).filter(Boolean)).toHaveLength(1);
});

test("one slow host does not block the ninth delivery", async () => {
  const { organizationId } = await addOrganization(hub);
  const slow = Promise.withResolvers<void>();
  const finished = new Set<string>();
  await hub.db.insert(outbox).values(
    Array.from({ length: 10 }, (_, i) => ({
      id: "fx" + i,
      key: "fx" + i,
      organizationId,
      kind: "mock",
      payload: {},
      runAt: new Date(Date.now() - 1000 + i),
    })),
  );
  const slots = deliveryPool(hub, {
    mock: async (_hub, row) => {
      if (row.id === "fx0") await slow.promise;
      finished.add(row.id);
    },
  });
  try {
    await expect.poll(() => finished.size, { timeout: 5000 }).toBe(9);
    expect(finished.has("fx0")).toBe(false);
  } finally {
    slow.resolve();
    await Promise.all(slots.map((slot) => slot.stop()));
  }
});

test("the hub warns at the machine disk floor and exports the measurement", async () => {
  const { owner } = await addOrganization(hub);
  const measure = vi.spyOn(fs, "statfs");
  try {
    measure.mockResolvedValue({ bavail: 4999, bsize: 2 ** 20 } as StatsFs);
    const metrics = await app.request("/metrics", {
      headers: { authorization: "Bearer " + token },
    });
    expect(await metrics.text()).toContain("shift_hub_disk_free_bytes " + 4999 * 2 ** 20);
    expect((await attention(hub, owner)).outages).toMatchObject([{ id: "disk" }]);
    measure.mockResolvedValue({ bavail: 5000, bsize: 2 ** 20 } as StatsFs);
    expect((await attention(hub, owner)).outages).toEqual([]);
  } finally {
    measure.mockRestore();
  }
});

test("an individual's model outage does not count against company connections", async () => {
  const { organizationId, owner } = await addOrganization(hub);
  await sql`insert into model_connection (id,organization_id,name,provider,credential_kind,owner_user_id,wires,models,problem)
    values ('private',${organizationId},'Private','openai','person',${owner.userId},'[]','[]','Offline')`;
  const metrics = await app.request("/metrics", { headers: { authorization: "Bearer " + token } });
  expect(await metrics.text()).toContain('shift_connections_failing{kind="model"} 0');
});
