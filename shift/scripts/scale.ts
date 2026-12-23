// node scripts/scale.ts [tabs=300] [seconds=45]. Creates and drops only its own database.
import { createHmac, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { projectPolicy } from "../contracts/src/projects.ts";
import { connect } from "../hub/src/db/client.ts";
import { migrateDatabase } from "../hub/src/db/migrate.ts";
import { hash } from "../hub/src/domain/core.ts";
import { adminUrl, databaseUrl } from "../hub/src/test/database.ts";
import { readFrames } from "../console/src/lib/live.ts";

const tabs = Number(process.argv[2] ?? 300),
  seconds = Number(process.argv[3] ?? 45);
const name = "shift_scale_" + randomBytes(8).toString("hex");
const db = databaseUrl(name),
  admin = connect(adminUrl, 1);
const secret = randomBytes(32).toString("hex");
const port = process.env.SCALE_PORT ?? "5020",
  origin = "http://127.0.0.1:" + port;
const processes = Number(process.env.SCALE_HUBS ?? 4);
const addresses = Array.from(
  { length: processes },
  (_, i) => "http://127.0.0.1:" + (Number(port) + i),
);
const machine = {
  protocol: 1,
  version: "0.1.0",
  engineVersion: "0.1.0",
  hostname: "builder",
  os: "linux",
  arch: "x64",
  cpus: 16,
  memoryMb: 65536,
  freeMemoryMb: 40000,
  freeDiskMb: 400000,
  slots: 1,
  isolation: "container",
  harnesses: [{ id: "claude", version: "2" }],
};
const credential = (i: number) => "shiftnode_" + hash(name + "node" + i);
const lease = (i: number) => "lease_" + hash(name + "lease" + i);
const users = Math.max(tabs, 300);
if (
  !Number.isInteger(tabs) ||
  tabs < 0 ||
  !Number.isInteger(seconds) ||
  seconds < 1 ||
  !Number.isInteger(processes) ||
  processes < 1
)
  throw new Error("Give a tab count, duration and at least one hub.");
function cookie(i: number) {
  const token = hash(name + "session" + i);
  return (
    "better-auth.session_token=" +
    encodeURIComponent(token + "." + createHmac("sha256", secret).update(token).digest("base64"))
  );
}
async function seed() {
  await migrateDatabase(db);
  const connection = connect(db, 1),
    sql = connection.sql;
  try {
    await sql`insert into organization(id,name,slug,created_at) values('o','Scale','scale',now())`;
    await sql`insert into "user"(id,name,email,email_verified) select 'u'||i,'Person '||i,'p'||i||'@example.test',true from generate_series(0,${users - 1}) i`;
    await sql`insert into member(id,organization_id,user_id,role,created_at) select 'm'||i,'o','u'||i,case when i<15 then 'admin' else 'member' end,now() from generate_series(0,${users - 1}) i`;
    await sql`insert into session(id,token,user_id,expires_at,updated_at) select 's'||i,encode(sha256(convert_to(${name}::text||'session'||i,'UTF8')),'hex'),'u'||i,now()+interval '1 day',now() from generate_series(0,${users - 1}) i`;
    await sql`insert into pool(id,organization_id,name,is_default) values('pool','o','Default',true)`;
    await sql`insert into agent(id,organization_id,name,coding_tool,runtime_mode) values('agent','o','Agent','claude','full-access')`;
    await sql`insert into project(id,organization_id,name,key,visibility,repository,clone_url,default_branch,policy,default_agent_id,next_job_number)
 select 'p'||i,'o','Service '||i,'S'||i,'organization','acme/service','https://git.example.test/service.git','main',${JSON.stringify(projectPolicy.parse({ maxConcurrentJobs: 5 }))}::text::jsonb,'agent',60000 from generate_series(0,39)i`;
    await sql`insert into machine(id,organization_id,pool_id,name,credential_hash,machine,last_seen_at,reach)
 select 'n'||i,'o','pool','Builder '||i,h,${JSON.stringify(machine)}::text::jsonb,now(),'private' from unnest(${Array.from({ length: 200 }, (_, i) => hash(credential(i)))}::text[]) with ordinality as x(h,n) cross join lateral (select n-1 i)y`;
    await sql`insert into job(id,organization_id,project_id,number,title,task,state,source_kind,requested_by,run_by,agent_id,base_branch,branch,generation,created_at,updated_at)
 select 'j'||i,'o','p'||case when i<190 then i%40 when i<1190 or i%10<4 then 0 else 1+i%39 end,
 i+1,'Fix rounding in ledger '||i,repeat('Refuse payments larger than the balance. ',4),
 case when i<190 then 'running' when i<1190 then 'queued' when i%25=0 then 'failed' else 'completed' end,
 'person','u'||(i%300),'u'||(i%300),'agent','main','shift/round-'||i,1,now()-i*interval '2 min',now()-i*interval '2 min' from generate_series(0,51189)i`;
    await sql`insert into change(job_id,organization_id,project_id,state,branch,head_sha,files,number,observed_at)
 select id,'o',project_id,case when number<=1190 then 'none' when number%101=0 then 'open' else 'merged' end,branch,
 case when number>1190 then repeat('a',40) end,'["src/ledger.ts"]',number,now() from job`;
    await sql`insert into attempt(id,organization_id,job_id,generation,machine_id,state,reason,lease_hash,lease_expires_at,deadline,input_cursor,input_acked,prompted)
 select 'a'||i,'o','j'||i,1,'n'||i,'running','start',h,now()+interval '90 seconds',now()+interval '2 hours',0,0,0 from unnest(${Array.from({ length: 190 }, (_, i) => hash(lease(i)))}::text[]) with ordinality as x(h,n) cross join lateral (select n-1 i)y`;
    await sql`analyze`;
  } finally {
    await connection.close();
  }
}

const end = new AbortController();
const { signal } = end;
let samples = new Map<string, number[]>(),
  errors = 0;
function error(e: unknown) {
  if (!signal.aborted && errors++ < 5)
    console.error(e instanceof Error ? e.message : "Request failed");
}
async function request(
  label: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
  node?: number,
) {
  const start = performance.now();
  const url =
    node !== undefined
      ? addresses[node % Math.max(1, processes - 2)]!
      : label === "transcript"
        ? (addresses.at(-2) ?? origin)
        : addresses.at(-1)!;
  const r = await fetch(url + path, {
    signal,
    headers: { ...headers, "content-type": "application/json" },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
  const data = await r.text();
  if (!r.ok) throw new Error(label + " " + r.status);
  const row = samples.get(label) ?? [];
  row.push(performance.now() - start);
  samples.set(label, row);
  return data;
}
async function loop(ms: number, run: () => Promise<unknown>) {
  await sleep(Math.random() * ms, undefined, { signal }).catch(() => {});
  while (!signal.aborted) {
    const started = performance.now();
    await run().catch(error);
    await sleep(Math.max(0, ms + started - performance.now()), undefined, { signal }).catch(
      () => {},
    );
  }
}
let connected = 0;
async function tab(i: number) {
  const headers = { cookie: cookie(i) };
  const job = i % 10 >= 6 && i % 10 < 9 ? "j" + (i % 190) : "";
  const response = await fetch((addresses.at(-2) ?? origin) + "/api/v1/live?log=" + job, {
    headers,
    signal,
  });
  if (!response.ok) throw new Error("live " + response.status);
  let after = 0;
  for await (const frame of readFrames(response.body!)) {
    if (frame.event === "ready") connected++;
    if (
      frame.event === "change" &&
      job &&
      JSON.parse(frame.data).some((n: { id: string }) => n.id === job)
    ) {
      const data = await request(
        "transcript",
        "/api/v1/jobs/" + job + "/events?after=" + after,
        headers,
      );
      after = JSON.parse(data).events.at(-1)?.seq ?? after;
    }
  }
}

async function run() {
  const key = randomBytes(32).toString("hex");
  const children = addresses.map((url, i) =>
    spawn(process.execPath, ["hub/src/main.ts"], {
      env: {
        ...process.env,
        SHIFT_URL: origin,
        SHIFT_HOST: "127.0.0.1",
        SHIFT_PORT: new URL(url).port,
        SHIFT_SECRET: secret,
        SHIFT_DATABASE_URL: db,
        SHIFT_ENCRYPTION_KEY: key,
        SHIFT_ROLE: i ? "api" : "all",
      },
      stdio: ["ignore", "ignore", "inherit"],
    }),
  );
  const exited = Promise.all(children.map((child) => once(child, "exit")));
  try {
    await Promise.all(
      addresses.map(async (url, index) => {
        for (let i = 0; ; i++) {
          if (children[index]!.exitCode !== null || i > 300) throw new Error("Hub failed to start");
          if (
            await fetch(url + "/healthz").then(
              (r) => r.ok,
              () => false,
            )
          )
            break;
          await sleep(100);
        }
      }),
    );
    for (let i = 0; i < 200; i++) {
      const h = { authorization: "Bearer " + credential(i) },
        l = { leaseToken: lease(i) };
      const path = "/node/v1/attempts/a" + i;
      void loop(15000, () =>
        request(
          "heartbeat",
          "/node/v1/heartbeat",
          h,
          {
            machine: { ...machine, freeMemoryMb: 30000 + Math.floor(Math.random() * 9000) },
            attempts: i < 190 ? [{ attemptId: "a" + i, ...l }] : [],
            lastError: null,
          },
          i,
        ),
      );
      if (i >= 190) {
        void loop(2500, () => request("claim", "/node/v1/claim", h, { wait: 0, freeSlots: 1 }, i));
        continue;
      }
      void loop(25000, () =>
        request("inputs", path + "/inputs", h, { ...l, after: 0, wait: 25 }, i),
      );
      let seq = 0;
      void loop(3000, () => {
        const at = new Date().toISOString();
        return request(
          "events",
          path + "/events",
          h,
          {
            ...l,
            events: [
              {
                seq: ++seq,
                type: "message",
                at,
                data: { itemId: "m" + seq, text: "Checking the ledger. ".repeat(30) },
              },
              {
                seq: ++seq,
                type: "command",
                at,
                data: {
                  itemId: "c" + seq,
                  command: "pnpm test",
                  output: "ok - rounds half to even ".repeat(40),
                  exitCode: 0,
                  status: "completed",
                },
              },
            ],
          },
          i,
        );
      });
    }
    for (let i = 0; i < tabs; i++) {
      void tab(i).catch(error);
      if (i % 10 === 9) await sleep(250);
    }
    for (let i = 0; i < 100 && connected < tabs; i++) await sleep(100);
    if (connected < tabs) throw new Error("Only " + connected + " streams connected");
    let who = 0;
    for (const [label, path] of Object.entries({
      recent: "jobs?states=completed,failed,canceled&limit=30",
      running: "jobs?states=assigned,running",
      queued: "jobs?states=queued,held,waiting",
      attention: "attention",
      search: "jobs?search=S0-1201",
    }))
      void loop(1500, () => request(label, "/api/v1/" + path, { cookie: cookie(who++ % users) }));
    await sleep(3000);
    samples = new Map();
    await sleep(seconds * 1000);
    console.log({
      processes,
      history: 50000,
      running: 190,
      queued: 1000,
      machines: 200,
      connected,
      seconds,
      errors,
    });
    console.table(
      [...samples].map(([request, v]) => {
        v.sort((a, b) => a - b);
        const percentile = (q: number) => Math.round(v[Math.ceil(v.length * q) - 1]!);
        return { request, count: v.length, p50: percentile(0.5), p95: percentile(0.95) };
      }),
    );
    if (errors || !samples.get("events")?.length || !samples.get("claim")?.length)
      process.exitCode = 1;
  } finally {
    end.abort();
    await sleep(1000);
    for (const child of children) child.kill();
    await exited;
  }
}
try {
  await admin.sql.unsafe('create database "' + name + '"');
  try {
    await seed();
    await run();
  } finally {
    await admin.sql.unsafe('drop database "' + name + '" with (force)');
  }
} finally {
  await admin.close();
}
