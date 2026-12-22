import { ONLINE_SECONDS } from "@lictory/shift-contracts";
import { sql } from "drizzle-orm";
import { workerPass } from "../db/schema.ts";
import { hash, sameHash, type Hub } from "../domain/core.ts";
import { router } from "../routes/kit.ts";

const providers = new WeakMap<Hub, Map<string, number>>();
export function providerFailure(hub: Hub, connection: string, status: number) {
  const counts = providers.get(hub) ?? new Map<string, number>();
  counts.set(connection, (counts.get(connection) ?? 0) + 1);
  providers.set(hub, counts);
  console.error(
    JSON.stringify({
      time: new Date().toISOString(),
      level: "error",
      message: "Model provider failed",
      connection,
      status,
    }),
  );
}

const localPass = new WeakMap<Hub, number>();
export async function passed(hub: Hub) {
  await hub.db
    .insert(workerPass)
    .values({ id: "recover" })
    .onConflictDoUpdate({ target: workerPass.id, set: { at: sql`now()` } });
  localPass.set(hub, Date.now());
}
async function ready(hub: Hub) {
  const [row] = await hub.db.execute<{ recent: boolean }>(
    sql`select exists(select 1 from worker_pass where id='recover' and at > now()-interval '30 seconds') recent`,
  );
  return (
    !!row?.recent &&
    (["api", "gateway"].includes(hub.config.SHIFT_ROLE) ||
      Date.now() - (localPass.get(hub) ?? 0) < 30000)
  );
}

// Operator-only, across the instance. Never export job, machine or error text.
async function metrics(hub: Hub) {
  const lines: string[] = [];
  function emit(name: string, value: unknown, labels: Record<string, string> = {}) {
    const fields = Object.entries(labels).map(([k, v]) => k + "=" + JSON.stringify(v));
    lines.push(
      `shift_${name}${fields.length ? "{" + fields.join(",") + "}" : ""} ${Number(value)}`,
    );
  }
  const [sizes] = await hub.db.execute(sql`select pg_database_size(current_database()) bytes,
 (select extract(epoch from now()-at) from worker_pass where id='recover') worker_age,
 (select extract(epoch from now()-min(state_since)) from job where state='queued') queue_age,
 (select extract(epoch from now()-min(run_at)) from outbox where state in ('queued','running') and run_at<=now()) outbox_age,
 (select count(*) from outbox where state='failed') failed`);
  emit("database_bytes", sizes!.bytes);
  emit("worker_pass_age_seconds", sizes!.worker_age ?? "NaN");
  emit("queue_age_seconds", sizes!.queue_age);
  emit("outbox_age_seconds", sizes!.outbox_age);
  emit("outbox_failed", sizes!.failed);
  for (const row of await hub.db.execute(sql`select state,count(*) n from job group by state`))
    emit("jobs", row.n, { state: String(row.state) });
  const [fleet] = await hub.db.execute(
    sql`select count(*) online,count(*) filter(where refusing) refusing from node where state<>'removed' and last_seen_at>now()-make_interval(secs=>${ONLINE_SECONDS})`,
  );
  emit("machines_online", fleet!.online);
  emit("machines_refusing", fleet!.refusing);
  for (const [connection, n] of providers.get(hub) ?? [])
    emit("provider_errors_total", n, { connection });
  for (const row of await hub.db
    .execute(sql`select b.id,b.limit_tokens,b.limit_micro_usd,sum(u.tokens) tokens,sum(u.micro_usd) micro_usd
 from budget b left join usage_day u on u.organization_id=b.organization_id and (b.project_id is null or u.project_id=b.project_id)
 and u.day>=date_trunc(b.period,now() at time zone 'utc')::date group by b.id`)) {
    const labels = { budget: String(row.id) };
    for (const unit of ["tokens", "micro_usd"])
      if (row["limit_" + unit] !== null) {
        emit("budget_limit_" + unit, row["limit_" + unit], labels);
        emit("budget_spent_" + unit, row[unit], labels);
      }
  }
  return lines.join("\n") + "\n";
}

export const health = router()
  .get("/healthz", (c) => c.json({ ok: true }))
  .get("/readyz", async (c) => {
    const ok = await ready(c.var.hub).catch(() => false);
    return c.json({ ok }, ok ? 200 : 503);
  })
  .get("/metrics", async (c) => {
    const { hub } = c.var;
    const address = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)
      ?.incoming?.socket?.remoteAddress;
    const local =
      hub.config.SHIFT_PROXY_HOPS === 0 &&
      ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address ?? "") &&
      !c.req.header("x-forwarded-for") &&
      !c.req.header("forwarded");
    const token = hub.config.SHIFT_METRICS_TOKEN;
    if (
      token ? !sameHash(hash(c.req.header("authorization") ?? ""), hash("Bearer " + token)) : !local
    )
      return c.notFound();
    return c.text(await metrics(hub), 200, {
      "content-type": "text/plain; version=0.0.4; charset=utf-8",
      "cache-control": "no-store",
    });
  });
