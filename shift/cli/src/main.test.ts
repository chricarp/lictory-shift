import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import type { TokenScope } from "@lictory/shift-contracts";
import { apiToken } from "@lictory/shift-hub/db/schema";
import { hash, newId, newSecret } from "@lictory/shift-hub/domain/core";
import { appendEvents, claim, finished, started } from "@lictory/shift-hub/domain/leases";
import { addNode, addOrganization, openWorld } from "@lictory/shift-hub/test/world";
import { afterAll, expect, test } from "vitest";
import { read } from "./session.ts";

const { hub, app, sql } = await openWorld();
const org = await addOrganization(hub);
const { node } = await addNode(hub, org.owner, org.poolId);
const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
await new Promise((resolve) => server.once("listening", resolve));
afterAll(() => void server.close());
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

async function token(scopes: TokenScope[]) {
  const value = newSecret("shift");
  await hub.db.insert(apiToken).values({
    id: newId("tok"),
    organizationId: org.organizationId,
    name: "CLI",
    hash: hash(value),
    userId: org.owner.userId,
    scopes,
  });
  return value;
}
const full = await token(["jobs:read", "jobs:write", "machines:read"]);

function cli(args: string[], env: Record<string, string> = {}, input?: string) {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("./main.ts", import.meta.url)), ...args],
    {
      env: {
        ...process.env,
        NO_COLOR: "1",
        SHIFT_URL: url,
        SHIFT_PROJECT: "PAY",
        SHIFT_TOKEN: full,
        ...env,
      },
    },
  );
  let [out, err] = ["", ""];
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  // A command that needs no input may end before it is written.
  child.stdin.on("error", () => {});
  child.stdin.end(input ?? "");
  return new Promise<{ out: string; err: string; code: number | null }>((resolve) =>
    child.on("close", (code) => resolve({ out, err, code })),
  );
}

test("reads the spend with a token for that, by what is asked for", async () => {
  await sql`insert into usage_total (organization_id,project_id,agent_id,requested_by,model,day,input_tokens,cached_input_tokens,cache_write_tokens,output_tokens,cost_micro_usd,calls,unpriced,estimated)
    values (${org.organizationId},${org.project.id},'','someone','sonnet',(now() at time zone 'utc')::date,900,0,0,100,2500000,3,0,0)`;
  const SHIFT_TOKEN = await token(["usage:read"]);
  const { out, code } = await cli(["usage"], { SHIFT_TOKEN });
  expect(code).toBe(0);
  expect(out).toMatch(new RegExp(`${org.project.name}\\s+\\$2\\.5000\\s+1000\\s+3`));
  const { groups } = JSON.parse(
    (await cli(["usage", "--by", "model", "--json"], { SHIFT_TOKEN })).out,
  );
  expect(groups).toMatchObject([{ key: "sonnet", costMicroUsd: 2_500_000 }]);
  expect((await cli(["usage", "--by", "color"], { SHIFT_TOKEN })).code).toBe(64);
  // The scope opens nothing else, and one for jobs shows only its owner's own.
  expect((await cli(["jobs"], { SHIFT_TOKEN })).out).not.toContain("PAY-");
  expect(JSON.parse((await cli(["usage", "--json"])).out).groups).toEqual([]);
});

test("refuses misplaced flags before starting or contacting the hub", async () => {
  for (const args of [
    ["start", "x", "--mine"],
    ["start", "x", "--exit-on-request"],
    ["cancel", "x", "--once", "k"],
    ["start", "x", "--timeout", "2"],
    ["start", "--pull", "PAY-1"],
    ["projects", "--all"],
    ["watch", "PAY-1", "--until", "unknown"],
  ])
    expect((await cli(args, { SHIFT_URL: "http://127.0.0.1:1" })).code).toBe(64);
});
test("starts a job, follows it, answers it and ends with its result", async () => {
  const following = cli(
    ["start", "Fix the rounding", "-", "--once", "k", "--watch"],
    {},
    "Totals are off.",
  );
  const given = await claimSoon();
  expect(given.job.prompt).toContain("Totals are off.");
  const lease = { leaseToken: given.leaseToken };
  await started(hub, node, given.attemptId, { ...lease, baseSha: "a".repeat(40) });
  const at = new Date().toISOString();
  await appendEvents(hub, node, given.attemptId, {
    ...lease,
    events: [
      { seq: 1, type: "message", at, data: { itemId: "a", text: "Look\u001b[2J here" } },
      {
        seq: 2,
        type: "request",
        at,
        data: { requestId: "r", kind: "permission", title: "Run the tests" },
      },
    ],
  });
  expect((await cli(["jobs"])).out).toMatch(/PAY-1\s+needs answer/);
  expect((await cli(["answer", "PAY-1", "maybe"])).code).toBe(64);
  expect((await cli(["answer", "pay-1", "yes"])).code).toBe(64);
  // A message is no answer. The request is still open below.
  const said = await cli(["say", "pay-1", "also the ledger", "--json"]);
  expect(JSON.parse(said.out)).toMatchObject({ waitsForAnswer: true });
  const [request] = JSON.parse((await cli(["answer", "pay-1", "--json"])).out);
  const stopped = await cli(["watch", "PAY-1", "--exit-on-request", "--json"]);
  expect(stopped.code).toBe(3);
  const stream = stopped.out
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(stream).toContainEqual(
    expect.objectContaining({ type: "request", requestId: request.id, jobId: given.job.id }),
  );
  expect(
    stream.find((e) => e.type === "event" && e.event.type === "request").event.data.requestId,
  ).toBe(request.id);
  expect(stream.at(-1)).toMatchObject({ type: "result", jobId: given.job.id });
  expect((await cli(["answer", "pay-1", "stale", "yes"])).code).toBe(6);
  expect(await cli(["answer", "pay-1", request.id, "yes"])).toMatchObject({ code: 0 });
  await finished(hub, node, given.attemptId, {
    ...lease,
    outcome: "failed",
    summary: null,
    error: "The tests fail.",
    pushed: null,
    lastSeq: 2,
    usage: null,
  });
  const { out, err, code } = await following;
  expect(code).toBe(1);
  expect(out).toContain("Look here");
  expect(out).not.toContain("\u001b[2J");
  expect(err).toContain("The tests fail.");
});

test("says what a token may not do", async () => {
  const { code, err } = await cli(["start", "x"], { SHIFT_TOKEN: await token(["jobs:read"]) });
  expect(code).toBe(6);
  expect(err).not.toContain("at ");
});

async function claimSoon() {
  for (;;) {
    const given = await claim(hub, node);
    if (given) return given;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test("a pull request needs no title, and what the hub says of it is shown", async () => {
  const { code, err } = await cli(["start", "--pull", "12"]);
  expect(code).toBe(6);
  expect(err).toContain("code host");
});
test("nothing to do has an exit code of its own", async () => {
  const refused = (kind: string) =>
    read(
      Promise.resolve({
        ok: false,
        status: 409,
        json: async () => ({ error: { kind, message: "So it is." } }),
      }),
    );
  await expect(refused("nothing_to_do")).rejects.toMatchObject({ exitCode: 7 });
  await expect(refused("conflict")).rejects.toMatchObject({ exitCode: 6 });
});
test("a shell loop does not feed the next task to this one, and failed input is explicit", async () => {
  const start = await cli(
    ["start", "Loop", "--once", "loop", "--json"],
    {},
    "This is another task",
  );
  expect(start.code).toBe(0);
  const job = JSON.parse(start.out);
  expect(job.task).toBe("Loop");
  const timeout = await cli([
    "start",
    "Loop",
    "--once",
    "loop",
    "--json",
    "--watch",
    "--timeout",
    "0.1",
  ]);
  expect(timeout.code).toBe(4);
  expect(JSON.parse(timeout.out.split("\n")[0]!)).toMatchObject({ type: "receipt", jobId: job.id });
  expect((await cli(["start", "Loop", "other", "--once", "loop"])).code).toBe(6);
  expect((await cli(["start", "Loop", "-"], {}, "x".repeat(50001))).code).toBe(64);
  expect((await cli(["watch", job.name, "--timeout", "0.1"])).code).toBe(4);
  expect((await cli(["watch", job.name, "--until", "ready"])).code).toBe(6);
  expect((await cli(["cancel", job.name])).code).toBe(0);
  const final = await cli(["watch", job.name, "--json"]);
  expect(final.code).toBe(2);
  const review = await cli(["watch", job.name, "--until", "ready", "--json"]);
  expect(review.code).toBe(2);
  expect(JSON.parse(review.out.trim().split("\n").at(-1)!).change.readiness.state).toBe(
    "unsupported",
  );
  const lines = final.out
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(lines.at(-1)).toMatchObject({ id: job.id, state: "canceled" });
  expect(lines[0]).toMatchObject({ type: "event", jobId: job.id, event: { seq: 1 } });
});

test("watch recovers from an unavailable hub and collects its final result", async () => {
  const started = await cli(["start", "Proxy", "--once", "proxy", "--json"]);
  const job = JSON.parse(started.out);
  const given = (await claim(hub, node))!;
  expect(given.job.id).toBe(job.id);
  await finished(hub, node, given.attemptId, {
    leaseToken: given.leaseToken,
    outcome: "failed",
    summary: null,
    error: "Failed.",
    pushed: null,
    lastSeq: 0,
    usage: null,
  });
  let tries = 0;
  const proxy = serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (tries++ === 0) return new Response("Offline", { status: 503 });
      return app.fetch(req);
    },
  });
  await new Promise((resolve) => proxy.once("listening", resolve));
  try {
    const { out, code } = await cli(["watch", job.name, "--json", "--timeout", "10"], {
      SHIFT_URL: "http://127.0.0.1:" + (proxy.address() as AddressInfo).port,
    });
    expect(code).toBe(1);
    expect(JSON.parse(out.trim().split("\n").at(-1)!)).toMatchObject({
      name: job.name,
      state: "failed",
    });
    expect(tries).toBeGreaterThan(2);
    expect((await cli(["watch", job.name, "--until", "ready", "--json"])).code).toBe(1);
    const again = await cli(["start", "Proxy", "--once", "proxy", "--json"]);
    expect(again.code).toBe(0);
    expect(JSON.parse(again.out)).toMatchObject({ id: job.id, state: "failed" });
    expect((await cli(["retry", job.name])).code).toBe(0);
    expect(JSON.parse((await cli(["show", job.name, "--json"])).out)).toMatchObject({
      state: "queued",
    });
  } finally {
    proxy.close();
  }
});

test("the project report includes other producers across pages without changing personal attention", async () => {
  const { organizationId, project, agentId } = org;
  const since = new Date().toISOString();
  await sql`insert into job(id,organization_id,project_id,number,title,task,source_kind,agent_id,base_branch,branch,state)
 select 'report'||i,${organizationId},${project.id},1000+i,'Night','Check','schedule',${agentId},'main','shift/report-'||i,case when i=1 then 'failed' else 'completed' end from generate_series(1,3)i`;
  await sql`insert into change(job_id,organization_id,project_id,branch,state) select id,organization_id,project_id,branch,case number when 1001 then 'none' when 1002 then 'pushed' else 'open' end from job where organization_id=${organizationId} and number>1000`;
  // From before: one is only looked at again, one merges now.
  await sql`insert into job(id,organization_id,project_id,number,title,task,source_kind,agent_id,base_branch,branch,state,state_since)
 select 'report'||i,${organizationId},${project.id},1000+i,'Night','Check','schedule',${agentId},'main','shift/report-'||i,'completed',now()-interval '9 days' from generate_series(4,5)i`;
  await sql`insert into change(job_id,organization_id,project_id,branch,state) select id,organization_id,project_id,branch,'open' from job where organization_id=${organizationId} and number>1003`;
  await sql`update change set state='merged' where job_id='report5'`;
  const args = ["report", "--since", since, "-p", "PAY", "--json"];
  const env = { SHIFT_TOKEN: await token(["jobs:read"]) };
  const report = async (...extra: string[]) =>
    JSON.parse((await cli([...args, ...extra], env)).out);
  const result = await report();
  expect(result.failed).toEqual({ agent: 1 });
  expect(result.jobs.map((j: { id: string }) => j.id).toSorted()).toEqual([
    "report1",
    "report2",
    "report3",
    "report5",
  ]);
  expect(result).toMatchObject({ finished: 2, merged: 1 });
  expect((await report("--mine")).jobs).toEqual([]);
  const page = await report("--limit", "1");
  expect(page.jobs).toHaveLength(1);
  expect((await report("--cursor", page.next)).jobs).toHaveLength(3);
  expect(JSON.parse((await cli(["attention", "--json"], env)).out).items).toEqual([]);
  expect(
    JSON.parse((await cli(["report", "--since", "2099-01-01", "--json"], env)).out).jobs,
  ).toEqual([]);
});

test("machines drain and resume use only the management scope and the machine id", async () => {
  const value = newSecret("shift");
  await hub.db.insert(apiToken).values({
    id: newId("tok"),
    organizationId: org.organizationId,
    name: "Fleet",
    hash: hash(value),
    userId: null,
    scopes: ["machines:write"],
    projectIds: [org.project.id],
  });
  for (const step of ["drain", "resume"]) {
    const result = await cli(["machines", step, node.id], { SHIFT_TOKEN: value });
    expect(result.code).toBe(0);
    expect((await sql`select state from machine where id=${node.id}`)[0]?.state).toBe(
      step === "drain" ? "draining" : "active",
    );
  }
  expect((await cli(["machines", "remove", node.id], { SHIFT_TOKEN: value })).code).toBe(64);

  const env = { SHIFT_TOKEN: value };
  expect((await cli(["machines", "off", "pi"], env)).code).toBe(0);
  const [row] =
    await sql`select mode from agent_versions where tool='pi' and organization_id=${org.organizationId}`;
  expect(row).toEqual({ mode: "off" });
  for (const wrong of [["off", "nothing"], ["fix", "pi"], ["fix", "pi", "latest"], ["off"]])
    expect((await cli(["machines", ...wrong], env)).code).toBe(64);
  const listed = await cli(["machines", "agents"], { SHIFT_TOKEN: full });
  expect(listed.out).toMatch(/pi +off/);
});
