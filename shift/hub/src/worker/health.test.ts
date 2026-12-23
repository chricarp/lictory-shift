import fs from "node:fs/promises";
import type { StatsFs } from "node:fs";
import { attention } from "../domain/attention.ts";
import { readFileSync } from "node:fs";
import { expect, test, vi } from "vitest";
import { createApp } from "../app.ts";
import { addOrganization, addMember, openWorld } from "../test/world.ts";
import { deliveryPool } from "./worker.ts";
import { passed } from "./health.ts";
import { deliveries } from "../routes/deliveries.ts";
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
    if (!/^shift_(?:budget|backup_age)_/.test(name)) expect(families).toContain(name);
  expect(text).not.toContain("confidential");
  const retry = async (p: Principal) =>
    (await by(p).request("/deliveries/one/retry", { method: "POST" })).status;
  expect(await retry((await addOrganization(hub)).owner)).toBe(404);
  expect(await retry(await addMember(hub, organizationId, "member"))).toBe(403);
  const result = await by(owner).request("/deliveries");
  expect(await result.text()).not.toContain("confidential");
  expect(await retry(owner)).toBe(200);
  expect(await retry(owner)).toBe(404);
  expect(await sql`select state,attempts from outbox where id='one'`).toMatchObject([
    { state: "queued", attempts: 0 },
  ]);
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
