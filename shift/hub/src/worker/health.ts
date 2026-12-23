import { ONLINE_SECONDS } from "@lictory/shift-contracts";
import { sql } from "drizzle-orm";
import { workerPass } from "../db/schema.ts";
import { hash, logLine, sameHash, type Hub } from "../domain/core.ts";
import { freeDiskBytes, lastBackup, underCompose } from "../domain/recovery.ts";
import { router } from "../routes/kit.ts";

const providers = new WeakMap<Hub, Map<string, number>>();
export function providerFailure(hub: Hub, connection: string, status: number) {
  const counts = providers.get(hub) ?? new Map<string, number>();
  counts.set(connection, (counts.get(connection) ?? 0) + 1);
  providers.set(hub, counts);
  logLine("error", "Model provider failed", { connection, status });
}

const localPass = new WeakMap<Hub, number>();
export async function passed(hub: Hub) {
  // Without the scripts beside it nobody runs backup.sh, and how it is saved instead only the operator knows.
  if (!localPass.has(hub) && underCompose())
    await hub.db.insert(workerPass).values({ id: "backup-start" }).onConflictDoNothing();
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

type Sample = [value: unknown, labels?: Record<string, string>];
// For whoever runs the instance, across organizations. Never export job, machine or error text.
// `deploy/prometheus-rules.yml` uses most of it: change the two together.
async function metrics(hub: Hub) {
  const lines: string[] = [];
  /** A family without samples is left out: `absent()` finds that, and nothing pretends to be zero. */
  function emit(name: string, help: string, samples: Sample[], type = "gauge") {
    if (!samples.length) return;
    lines.push(`# HELP shift_${name} ${help}`, `# TYPE shift_${name} ${type}`);
    for (const [value, labels = {}] of samples) {
      const fields = Object.entries(labels).map(([k, v]) => k + "=" + JSON.stringify(v));
      lines.push(
        `shift_${name}${fields.length ? "{" + fields.join(",") + "}" : ""} ${Number(value)}`,
      );
    }
  }
  const [one] = await hub.db.execute(sql`select pg_database_size(current_database()) bytes,
 (select extract(epoch from now()-at) from worker_pass where id='recover') worker_age,
 (select extract(epoch from now()-min(state_since)) from job where state='queued') queue_age,
 (select extract(epoch from now()-min(run_at)) from outbox where state in ('queued','running') and run_at<=now()) outbox_age,
 (select count(*) from outbox where state='failed') failed`);
  emit("hub_disk_free_bytes", "Free space on the hub in bytes.", [
    [await freeDiskBytes().catch(() => NaN)],
  ]);
  emit("database_bytes", "Size of the database.", [[one!.bytes]]);
  emit("worker_pass_age_seconds", "Since a worker last looked for lost jobs.", [
    [one!.worker_age ?? "NaN"],
  ]);
  emit("queue_age_seconds", "How long the job that waits longest has waited.", [[one!.queue_age]]);
  emit("outbox_age_seconds", "How late the oldest delivery is.", [[one!.outbox_age]]);
  emit("outbox_failed", "Deliveries Shift gave up on. Settings, Failed deliveries lists them.", [
    [one!.failed],
  ]);
  const jobs = await hub.db.execute(sql`select state,count(*) n from job group by state`);
  emit(
    "jobs",
    "Jobs by state.",
    jobs.map((r) => [r.n, { state: String(r.state) }]),
  );
  const [fleet] = await hub.db.execute(
    sql`select count(*) filter(where online and state='active') answering,count(*) filter(where online and refusing and state='active' and machine->>'updating' is null) refusing,count(*) filter(where not online and state='active') offline
 from (select state,refusing,machine,last_seen_at>now()-make_interval(secs=>${ONLINE_SECONDS}) online from machine where state<>'removed') n`,
  );
  emit(
    "machines",
    "Machines in service: ready for jobs, answering but refusing them, or offline.",
    [
      [Number(fleet!.answering) - Number(fleet!.refusing), { state: "ready" }],
      [fleet!.refusing, { state: "refusing" }],
      [fleet!.offline, { state: "offline" }],
    ],
  );
  const ended = await hub.db.execute(
    sql`select state,coalesce(cause,'none') cause,count(*) n from attempt where ended_at is not null group by 1,2`,
  );
  emit(
    "attempts_ended_total",
    "Runs of jobs that ended, and why. One job can take several.",
    ended.map((r) => [r.n, { state: String(r.state), cause: String(r.cause) }]),
    "counter",
  );
  const [down] = await hub.db.execute(
    sql`select (select count(*) from model_connection c where owner_user_id is null and enabled and removed_at is null and (problem is not null or ${open("model")})) model,
 (select count(*) from connection c where kind<>'lictory' and secret_id is not null and (problem is not null or ${open("host")})) host`,
  );
  emit("connections_failing", "Model connections and code hosts that do not work now.", [
    [down!.model, { kind: "model" }],
    [down!.host, { kind: "code_host" }],
  ]);
  emit(
    "provider_errors_total",
    "Refusals and outages of model providers, seen by this process.",
    [...(providers.get(hub) ?? [])].map(([connection, n]) => [n, { connection }]),
    "counter",
  );
  const budgets = await hub.db
    .execute(sql`select b.id,b.limit_tokens,b.limit_micro_usd,sum(u.input_tokens+u.output_tokens) tokens,sum(u.cost_micro_usd+u.unpriced_micro_usd) micro_usd
 from budget b left join usage_total u on u.organization_id=b.organization_id and (b.project_id is null or u.project_id=b.project_id)
 and u.day>=date_trunc(b.period,now() at time zone 'utc')::date group by b.id`);
  for (const unit of ["tokens", "micro_usd"]) {
    const limited = budgets.filter((b) => b["limit_" + unit] !== null);
    const of = (column: string) =>
      limited.map((b): Sample => [b[column], { budget: String(b.id) }]);
    const what = unit === "tokens" ? "tokens" : "millionths of a dollar";
    emit("budget_limit_" + unit, `What a budget allows, in ${what}.`, of("limit_" + unit));
    emit("budget_spent_" + unit, `What is spent of it, in ${what}.`, of(unit));
  }
  const backup = await lastBackup(hub);
  if (backup.age !== null)
    emit("backup_age_seconds", "Since backup.sh last made a backup.", [[backup.age]]);
  emit("backup_failed", "1 when the nightly backup failed or is overdue.", [
    [backup.problem ? 1 : 0],
  ]);
  return lines.join("\n") + "\n";
}
const open = (kind: string) =>
  sql`exists(select 1 from breaker b where b.organization_id=c.organization_id and b.kind=${kind} and b.key=c.id and b.until is not null)`;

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
