// Fills an empty database with a synthetic organization, made by the hub's own domain functions.
//   SHIFT_DATABASE_URL=… SEED_PASSWORD=… node dev/seed.ts [--live | --empty]
// `--empty` stops after the organization and its owner, for the first-run path.
// `--live` keeps the nodes online and the running jobs talking until it is stopped.
// Run the hub beside it with SHIFT_ROLE=api: a worker would try to reach the invented code host.
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { Cause } from "@lictory/shift-contracts/causes";
import {
  projectPolicy,
  type CodingTool,
  type MachineReport,
  type NodeEventType,
} from "@lictory/shift-contracts";
import { createAuth } from "../../hub/src/auth/auth.ts";
import { readConfig } from "../../hub/src/config.ts";
import { member } from "../../hub/src/db/auth-schema.ts";
import { connect } from "../../hub/src/db/client.ts";
import { migrateDatabase } from "../../hub/src/db/migrate.ts";
import {
  agentVersions,
  connection as link,
  jobChange,
  pool,
  usageRecord,
  type KnownRelease,
  type MachineAgent,
} from "../../hub/src/db/schema.ts";
import { createToken } from "../../hub/src/auth/tokens.ts";
import { loadPerson, type Person } from "../../hub/src/domain/access.ts";
import { reportFailure } from "../../hub/src/domain/breaker.ts";
import { createBudget } from "../../hub/src/domain/budgets.ts";
import { applyObservation, decideChange, locked } from "../../hub/src/domain/changes.ts";
import { saveConnection } from "../../hub/src/domain/connections.ts";
import { newId, write, type Hub } from "../../hub/src/domain/core.ts";
import { putProjectSecret, saveEnvironment } from "../../hub/src/domain/environment.ts";
import {
  createEnrollment,
  createPool,
  enroll,
  nodeByCredential,
  setNode,
} from "../../hub/src/domain/fleet.ts";
import {
  cancelJob,
  holdJob,
  lockJob,
  log,
  messageJob,
  startJob,
} from "../../hub/src/domain/jobs.ts";
import type { SignInReport } from "../../contracts/src/sign-ins.ts";
import { appendEvents, claim, finished, heartbeat, started } from "../../hub/src/domain/leases.ts";
import { createConnection, createAgent } from "../../hub/src/domain/models.ts";
import {
  createOrganization,
  invite,
  needsSetup,
  newUser,
} from "../../hub/src/domain/organizations.ts";
import { createProject } from "../../hub/src/domain/projects.ts";
import { storeSecret } from "../../hub/src/domain/secrets.ts";
import { saveSchedule } from "../../hub/src/domain/schedules.ts";
import type { Proof } from "../../hub/src/hosts/port.ts";
import { openBus } from "../../hub/src/live/bus.ts";
import { cartChange, chargeChange, handlerChange, refundChange } from "./diffs.ts";

const config = readConfig({
  SHIFT_URL: "http://127.0.0.1:4800",
  SHIFT_SECRET: "x".repeat(32),
  SHIFT_ENCRYPTION_KEY: "0".repeat(64),
  ...process.env,
});
await migrateDatabase(config.SHIFT_DATABASE_URL);
const connection = connect(config.SHIFT_DATABASE_URL, 5);
const hub: Hub = { db: connection.db, config, bus: await openBus(connection.sql) };
if (!(await needsSetup(hub.db)))
  throw new Error("This database is not empty. The seed fills a new one.");

const password = process.env.SEED_PASSWORD ?? randomBytes(12).toString("base64url");
const passwordHash = await (await createAuth(config, hub.db).$context).password.hash(password);
const sha = (text: string) => createHash("sha1").update(text).digest("hex");
const minutes = (n: number) => new Date(Date.now() - n * 60_000);
/** For what no domain function does on purpose: moving things into the past. */
const { sql } = connection;

// -------------------------------------------------------------- organization

const organizationId = newId("org");
const people = await write(hub, organizationId, async (w) => {
  const olivia = await newUser(w, "olivia@example.test", "Olivia Okafor", passwordHash);
  const by = { kind: "person" as const, id: olivia.id, name: olivia.name };
  await createOrganization(w, { name: "Northwind", slug: "northwind", ownerUserId: olivia.id }, by);
  const ids = [olivia.id];
  if (process.argv.includes("--empty")) return ids;
  for (const [name, role] of [
    ["Mateo Lindqvist", "member"],
    ["Priya Raman", "member"],
    ["Jonas Weber", "admin"],
    ["Viewing Vera", "viewer"],
  ] as const) {
    const added = await newUser(
      w,
      `${name.split(" ")[0]!.toLowerCase()}@example.test`,
      name,
      passwordHash,
    );
    await w.tx
      .insert(member)
      .values({ id: newId("mem"), organizationId, userId: added.id, role, createdAt: new Date() });
    ids.push(added.id);
  }
  return ids;
});
const load = async (id: string): Promise<Person> => (await loadPerson(hub.db, organizationId, id))!;
if (people.length === 1) {
  console.log("Seeded an empty organization. Sign in as olivia@example.test.");
  process.exit();
}
const [olivia, mateo, priya] = (await Promise.all(people.map(load))) as [Person, Person, Person];

const price = (input: number, cachedInput: number, output: number) => ({
  input: input * 1e6,
  cachedInput: cachedInput * 1e6,
  output: output * 1e6,
});
const anthropic = await createConnection(hub, olivia, {
  name: "Anthropic",
  provider: "anthropic",
  credentialKind: "workload",
  secret: "synthetic",
  models: [
    { id: "large-synthetic", price: price(5, 0.5, 25) },
    { id: "swift-synthetic", price: price(1, 0.1, 5) },
  ],
});
const openai = await createConnection(hub, olivia, {
  name: "OpenAI",
  provider: "openai",
  credentialKind: "workload",
  secret: "synthetic",
  models: [{ id: "code-synthetic", price: price(2, 0.2, 12) }, { id: "code-synthetic-next" }],
});
const gpu = await createConnection(hub, olivia, {
  name: "Our GPUs",
  provider: "self-hosted",
  credentialKind: "private",
  wires: ["openai-chat"],
  baseUrl: process.env.SEED_MODEL_URL ?? "http://127.0.0.1:4879/v1",
  models: [{ id: "small-synthetic" }],
});
const mine = await createConnection(hub, olivia, {
  name: "My Claude subscription",
  provider: "plan",
  codingTool: "claude",
  credentialKind: "person",
});
// One sign-in of the company: every job that uses it can read it.
const seat = await createConnection(hub, olivia, {
  name: "Company Codex seat",
  provider: "plan",
  codingTool: "codex",
  credentialKind: "workload",
});
const makeAgent = async (over: Parameters<typeof createAgent>[2]) => ({
  ...over,
  model: over.model ?? "synthetic",
  id: await createAgent(hub, olivia, over),
});
const careful = await makeAgent({
  name: "Claude, careful",
  codingTool: "claude",
  connectionId: anthropic,
  model: "large-synthetic",
  options: { effort: "high" },
  runtimeMode: "auto-accept-edits",
});
const codex = await makeAgent({
  name: "Codex",
  codingTool: "codex",
  connectionId: openai,
  model: "code-synthetic",
  options: { reasoningEffort: "medium" },
});
const small = await makeAgent({
  name: "OpenCode, small jobs",
  codingTool: "opencode",
  connectionId: gpu,
  model: "small-synthetic",
  maxMinutes: 30,
});
await makeAgent({ name: "Mine", codingTool: "claude", connectionId: mine, model: null });
await makeAgent({
  name: "Pi, trial",
  codingTool: "pi",
  connectionId: gpu,
  model: "small-synthetic",
});

const github = await saveConnection(hub, olivia, {
  name: "GitHub",
  kind: "github",
  config: { baseUrl: "https://git.example.test" },
  secret: "synthetic",
  webhookSecret: "synthetic-webhook-secret",
});
await saveConnection(hub, olivia, {
  name: "GitLab, platform team",
  kind: "gitlab",
  config: { baseUrl: "https://gitlab.example.test" },
  secret: "synthetic",
});

const make = (
  name: string,
  key: string,
  repository: string,
  over: object = {},
  policy: object = {},
) =>
  createProject(hub, olivia, {
    name,
    key,
    repository: {
      connectionId: github.id,
      fullName: `northwind/${repository}`,
      cloneUrl: `https://git.example.test/northwind/${repository}.git`,
    },
    defaultAgentId: careful.id,
    policy: projectPolicy.parse({
      maxConcurrentJobs: 20,
      requiredChecks: ["test", "lint"],
      ...policy,
    }),
    ...over,
  });
const payments = await make("Payments", "PAY", "payments", {
  instructions: "Money is an integer of the smallest unit. Every migration is additive.",
  setupCommand: "pnpm install --frozen-lockfile",
});
const storefront = await make(
  "Storefront",
  "WEB",
  "storefront",
  {},
  { mergeBy: "shift", maxFollowUps: 0 },
);
const infra = await make(
  "Infrastructure",
  "OPS",
  "infrastructure",
  { visibility: "private" },
  { allowedHosts: ["registries", "*.example.test"] },
);

// --------------------------------------------------------------------- fleet

const machine: MachineReport = {
  protocol: 1,
  version: "0.3.0",
  updates: true,
  engineVersion: "0.1.17",
  hostname: "builder-1.example.test",
  os: "linux",
  arch: "x64",
  cpus: 32,
  memoryMb: 128_000,
  freeMemoryMb: 71_400,
  freeDiskMb: 812_000,
  slots: 8,
  isolation: "container",
  harnesses: [],
};
const [main] = await hub.db.select().from(pool);
await createPool(hub, olivia, { name: "Production access", projectIds: [infra.id] });
const secure = (await hub.db.select().from(pool)).find((p) => p.id !== main!.id)!;
const guarded = await makeAgent({
  name: "Claude, production",
  codingTool: "claude",
  connectionId: anthropic,
  model: "large-synthetic",
  runtimeMode: "auto-accept-edits",
});
const join = async (name: string, poolId: string, over: Partial<MachineReport> = {}) => {
  const { token } = await createEnrollment(hub, olivia, poolId);
  const report = { ...machine, hostname: `${name}.example.test`, ...over };
  const { credential } = await enroll(hub, { token, name, machine: report });
  return { report, row: await nodeByCredential(hub, credential) };
};
const builder = await join("builder-1", main!.id);
const second = await join("builder-2", main!.id, {
  arch: "arm64",
  freeMemoryMb: 9_300,
  freeDiskMb: 41_000,
  slots: 4,
  version: "0.2.9",
});
const third = await join("builder-3", main!.id, { freeMemoryMb: 52_000, slots: 4 });
const vault = await join("vault-1", secure.id, {
  slots: 2,
  version: "0.2.9",
  updateFailed: "0.3.0",
  harnesses: [{ id: "claude", version: "2.1.340" }],
});
const waiting = await join("vault-2", secure.id, { slots: 2, version: "0.2.9" });
const old = await join("mac-mini-office", main!.id, {
  os: "darwin",
  arch: "arm64",
  version: "0.2.4",
  updates: false,
  slots: 2,
  isolation: "process",
  harnesses: [],
});
await setNode(hub, olivia, old.row.id, "drain");

// Claude Code moves, Codex stopped at the first machine, Copilot went back, Pi is off.
const releasesOf = (versions: Record<string, number>): KnownRelease[] =>
  Object.entries(versions).map(([version, days]) => ({
    version,
    integrity: `sha512-${"A".repeat(86)}==`,
    publishedAt: new Date(Date.now() - days * 86_400_000).toISOString(),
    parts: [],
  }));
const versions: Record<
  CodingTool,
  Omit<typeof agentVersions.$inferInsert, "tool" | "organizationId">
> = {
  claude: {
    releases: releasesOf({ "2.1.357": 1, "2.1.354": 4, "2.1.352": 9 }),
    stable: "2.1.354",
    newest: "2.1.357",
  },
  codex: {
    releases: releasesOf({ "0.181.0": 3, "0.180.0": 8 }),
    newest: "0.181.0",
    stopped: {
      "0.181.0": {
        nodeId: third.row.id,
        machine: "builder-3",
        reason: "It does not start: missing shared library libssl.so.4",
        at: new Date(Date.now() - 3_600_000).toISOString(),
      },
    },
  },
  copilot: {
    mode: "held",
    version: "1.0.127",
    releases: releasesOf({ "1.0.129": 5, "1.0.127": 11 }),
    newest: "1.0.129",
  },
  opencode: { releases: releasesOf({ "2.6.7": 6 }), newest: "2.6.7" },
  pi: { mode: "off", releases: releasesOf({ "1.11.0": 4 }), newest: "1.11.0" },
};
await hub.db.insert(agentVersions).values(
  (Object.keys(versions) as CodingTool[]).map((tool) => ({
    organizationId: main!.organizationId,
    tool,
    ...versions[tool],
    checkedAt: new Date(Date.now() - 2 * 3_600_000),
    nextCheckAt: new Date(Date.now() + 86_400_000),
  })),
);
for (const { row, report } of [builder, second, third, waiting]) {
  const has = (
    use: string,
    previous: string | null = null,
    ran: string[] = [use],
  ): MachineAgent => ({
    use,
    previous,
    ran,
    next: null,
    since: new Date().toISOString(),
  });
  const first = row.id === builder.row.id;
  const agents = {
    claude: first ? has("2.1.354", "2.1.352", ["2.1.352"]) : has("2.1.352"),
    codex: has("0.180.0"),
    copilot: has("1.0.127"),
    opencode: has("2.6.7"),
  };
  report.agents = Object.entries(agents).flatMap(([id, { use, previous }]) =>
    [use, previous]
      .filter((v) => v !== null)
      .map((version) => ({ id: id as CodingTool, version, state: "ready" as const })),
  );
  await sql`update machine set agents = ${JSON.stringify(agents)}::jsonb where id = ${row.id}`;
  await heartbeat(hub, row, { machine: report, attempts: [], lastError: null, signIns: [] });
}
// Good on one machine; on the second one plan is about to end and the other did.
const days = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();
const signedIn = (connectionId: string, over: Partial<SignInReport> = {}): SignInReport => ({
  connectionId,
  serial: `seed-${connectionId}`,
  state: "signed_in",
  account: "olivia@example.test",
  until: days(24),
  problem: null,
  checkedAt: new Date().toISOString(),
  ...over,
});
for (const [node, signIns] of [
  [builder, [signedIn(mine), signedIn(seat, { account: "shift@example.test", until: null })]],
  [
    second,
    [
      signedIn(mine, { until: days(3) }),
      signedIn(seat, { state: "ended", until: null, problem: "OpenAI ended this sign-in." }),
    ],
  ],
] as const)
  await heartbeat(hub, node.row, {
    machine: node.report,
    attempts: [],
    lastError: null,
    signIns: [...signIns],
  });

// ---------------------------------------------------------------------- jobs

type Line = readonly [NodeEventType, Record<string, unknown>];
type Run = {
  on: typeof builder;
  attemptId: string;
  leaseToken: string;
  jobId: string;
  branch: string;
  seq: number;
};
let item = 0;
const id = () => `item-${++item}`;
const say = (text: string): Line => ["message", { itemId: id(), text }];
const think = (text: string): Line => ["reasoning", { itemId: id(), text }];
const run = (command: string, output = "", exitCode = 0): Line => [
  "command",
  { itemId: id(), command, output, exitCode, status: exitCode ? "failed" : "completed" },
];
const tool = (name: string, input: object, output = ""): Line => [
  "tool",
  { itemId: id(), name, input, output, status: "completed" },
];
const edit = (
  ...files: [string, number, number, ("add" | "modify" | "delete" | "rename")?][]
): Line => [
  "file_change",
  {
    files: files.map(([path, additions, deletions, kind = "modify"]) => ({
      path,
      additions,
      deletions,
      kind,
    })),
  },
];

async function begin(
  who: Person,
  where: { id: string },
  title: string,
  task: string,
  over: {
    agentId?: string;
    interactive?: boolean;
    on?: typeof builder;
  } = {},
): Promise<Run> {
  const { on = builder, ...input } = over;
  const { job: row } = await startJob(hub, who, {
    projectId: where.id,
    title,
    task,
    ...input,
  });
  const given = await claim(hub, on.row);
  if (given?.job.id !== row.id) throw new Error(`${title} was not the job the node got`);
  const lease = { attemptId: given.attemptId, leaseToken: given.leaseToken };
  await started(hub, on.row, given.attemptId, { ...lease, baseSha: sha("base") });
  return { on, ...lease, jobId: row.id, branch: row.branch, seq: 0 };
}
/** Events, spread over the minutes before now. */
async function emit(r: Run, lines: readonly Line[], from = 0, to = 0) {
  for (let i = 0; i < lines.length; i += 200) {
    const events = lines.slice(i, i + 200).map(([type, data], n) => ({
      seq: ++r.seq,
      type,
      data,
      at: minutes(from + ((to - from) * (i + n)) / lines.length).toISOString(),
    }));
    await appendEvents(hub, r.on.row, r.attemptId, { leaseToken: r.leaseToken, events });
  }
}
const head = (r: Run) => sha(`${r.jobId}:head`);
async function end(
  r: Run,
  summary: string,
  files: string[] | null,
  error: string | null = null,
  cause?: Cause,
) {
  await finished(hub, r.on.row, r.attemptId, {
    leaseToken: r.leaseToken,
    outcome: error ? "failed" : "completed",
    summary: error ? null : summary,
    error,
    ...(cause && { cause }),
    pushed: files && { branch: r.branch, headSha: head(r), files },
    publication: files ? "updated" : "none",
    headSha: files ? head(r) : sha("base"),
    lastSeq: r.seq,
    usage: null,
  });
}
/** What the change looks like, as the node would have reported it. */
const changed = async (r: Run, files: ReturnType<typeof refundChange>) =>
  void (await hub.db.insert(jobChange).values({
    jobId: r.jobId,
    organizationId,
    attemptId: r.attemptId,
    base: sha("base"),
    head: head(r),
    files,
    truncated: false,
    patch: files.map((f) => f.patch).join(""),
  }));
let pulls = 411;
const check = (
  name: string,
  conclusion: Proof["conclusion"],
  detail: string | null = null,
): Proof => ({
  kind: "check",
  name,
  conclusion,
  url: "https://git.example.test/checks/1",
  detail,
});
async function observe(r: Run, proof: Proof[], files: string[], state: "open" | "merged" = "open") {
  await write(hub, organizationId, async (w) => {
    const ctx = await locked(w, r.jobId);
    const number = ctx.c.number ?? ++pulls;
    const url = `https://git.example.test/${ctx.p.repository}/pull/${number}`;
    const pull = {
      number,
      url,
      headSha: head(r),
      state,
      mergedSha: state === "merged" ? sha(url) : null,
      draft: false,
      base: ctx.j.baseBranch,
    };
    await applyObservation(w, ctx, { pull, proof, files, diff: null });
  });
}
const age = async (r: Pick<Run, "jobId">, created: number, updated = created) => {
  const [from, begun, to] = [created, created - 0.5, updated].map((n) =>
    minutes(n).toISOString(),
  ) as [string, string, string];
  await sql`update job set created_at = ${from}, updated_at = ${to},
    started_at = case when started_at is null then null else ${begun}::timestamptz end,
    ended_at = case when ended_at is null then null else ${to}::timestamptz end
    where id = ${r.jobId}`;
  await sql`update attempt set created_at = ${from}, started_at = ${begun},
    ended_at = case when ended_at is null then null else ${to}::timestamptz end
    where job_id = ${r.jobId}`;
  await sql`update job_request set created_at = ${to} where job_id = ${r.jobId}`;
  await sql`update change set updated_at = ${to} where job_id = ${r.jobId}`;
  // What the hub wrote itself carries the time of the seed.
  await sql`update job_event e set at = least(greatest(coalesce(
      (select max(b.at) from job_event b where b.job_id = e.job_id and b.seq < e.seq and b.at <= ${to}),
      ${from}::timestamptz), ${from}::timestamptz), ${to}::timestamptz)
    where e.job_id = ${r.jobId} and (e.at > ${to}::timestamptz or e.at < ${from}::timestamptz)`;
};
/** One model call, some minutes ago, in the record, the job and what budgets count. */
async function spend(
  r: Pick<Run, "jobId" | "attemptId">,
  where: { id: string },
  model: string,
  input: number,
  output: number,
  costMicroUsd: number | null,
  ago = 1,
) {
  const cached = Math.round(input * 0.8);
  const at = minutes(ago);
  await hub.db.insert(usageRecord).values({
    id: newId("use"),
    organizationId,
    projectId: where.id,
    jobId: r.jobId,
    attemptId: r.attemptId,
    model,
    source: "gateway",
    inputTokens: input,
    cachedInputTokens: cached,
    outputTokens: output,
    costMicroUsd,
    at,
  });
  await sql`update job set input_tokens = input_tokens + ${input},
    cached_input_tokens = cached_input_tokens + ${cached},
    output_tokens = output_tokens + ${output},
    cost_micro_usd = cost_micro_usd + ${costMicroUsd}::bigint where id = ${r.jobId}`;
}

const testOutput = ` RUN  v5.1.2 /workspace

 ✓ src/refunds/partial.test.ts (14 tests) 212ms
 ✓ src/refunds/ledger.test.ts (31 tests) 488ms
 ✓ src/api/refunds.test.ts (22 tests) 1204ms

 Test Files  3 passed (3)
      Tests  67 passed (67)`;
const preparing: Line[] = [
  ["status", { phase: "preparing" }],
  ["status", { phase: "setup", message: "pnpm install --frozen-lockfile" }],
  ["status", { phase: "working" }],
];
const refundWork: Line[] = [
  ...preparing,
  think(
    "The refund endpoint takes a full amount only. The ledger already stores signed entries, so a partial refund is another entry.",
  ),
  say("I'll look at how refunds reach the ledger first."),
  tool(
    "Read",
    { file_path: "src/refunds/refund.ts" },
    "export async function refund(payment: Payment) {\n  …\n}",
  ),
  tool(
    "Grep",
    { pattern: "refundedAmount", path: "src" },
    "src/refunds/refund.ts:18\nsrc/ledger/entries.ts:44",
  ),
  run(
    "git log --oneline -5 -- src/refunds",
    "9f2c1ab Record the refund reason\n1b77e02 Move refunds to the ledger",
  ),
  [
    "plan",
    {
      itemId: id(),
      text: "- [x] Read the refund path\n- [x] Add `amount` to the endpoint\n- [ ] Refuse more than what is left\n- [ ] Cover two refunds at the same time",
    },
  ],
  say(
    "`refund()` always takes the whole payment. I'll add an `amount`, and check what is left **under the payment's row lock** so two refunds at the same moment cannot give back more than was paid.",
  ),
  edit(
    ["src/refunds/refund.ts", 41, 12],
    ["src/api/refunds.ts", 18, 4],
    ["src/refunds/partial.test.ts", 126, 0, "add"],
  ),
  run(
    "pnpm test src/refunds",
    " ✗ src/refunds/partial.test.ts > refuses more than what is left\n   AssertionError: expected 200 to be 409\n\n Tests  1 failed | 13 passed",
    1,
  ),
  think("The check reads the payment before the lock. It has to read again after."),
  edit(["src/refunds/refund.ts", 6, 5]),
  run("pnpm test", testOutput),
  [
    "subagent",
    {
      itemId: id(),
      title: "Check the API documentation",
      codingTool: "claude",
      status: "completed",
    },
  ],
  edit(["docs/api/refunds.md", 22, 3]),
  ["checkpoint", { ref: "", sha: sha("checkpoint") }],
];
const refundSummary = `Refunds accept an \`amount\`. Without one, everything that is left is refunded, as before.

- The remaining amount is checked under the payment's row lock.
- More than what is left answers \`409\` with the amount still refundable.
- The webhook payload gained \`refund.remaining\`.

| Case | Before | Now |
| --- | --- | --- |
| Full refund | 200 | 200 |
| Partial refund | 400 | 200 |
| Two at once | both | one |

\`\`\`ts
await refund(payment, { amount: 1250 });
\`\`\``;
const refundFiles = [
  "src/refunds/refund.ts",
  "src/api/refunds.ts",
  "src/refunds/partial.test.ts",
  "docs/api/refunds.md",
];
const passed = [check("test", "success"), check("lint", "success"), check("build", "success")];
const reviewed: Proof = {
  kind: "review",
  name: "priya-r",
  conclusion: "success",
  url: null,
  detail: null,
};

/** Merged work of the past days, so lists have a past. */
const history: (Run & { project: { id: string }; by: { model: string } })[] = [];
for (const [i, title] of [
  "Round fees to the smallest unit once",
  "Retry webhook deliveries with backoff",
  "Remove the legacy card form",
  "Show the VAT number on invoices",
  "Speed up the monthly statement query",
  "Fix the time zone of payout dates",
  "Add an index for open disputes",
  "Localize the receipt email",
].entries()) {
  const at = 60 * 27 + i * 700;
  const r = await begin(
    [olivia, mateo, priya][i % 3]!,
    i % 3 === 2 ? storefront : payments,
    title,
    `${title}.`,
    { agentId: [careful, codex, small][i % 3]!.id },
  );
  await emit(
    r,
    [...preparing, say(`Done: ${title.toLowerCase()}.`), run("pnpm test", testOutput)],
    at,
    at - 20,
  );
  await end(r, `${title}. Covered by tests.`, ["src/index.ts"]);
  await observe(r, [...passed, reviewed], ["src/index.ts"]);
  await observe(r, [], ["src/index.ts"], "merged");
  await age(r, at, at - 25);
  history.push({
    ...r,
    project: i % 3 === 2 ? storefront : payments,
    by: [careful, codex, small][i % 3]!,
  });
}

/** A working day and a night: what each machine ran, how it went, and when. */
const day: [string, "pay" | "web", 0 | 1 | 2, number, number, string?, Cause?][] = [
  // title, project, machine, hours ago, minutes, error, cause
  ["Return the balance with every payout", "pay", 0, 23.4, 48],
  ["Paginate the customer list", "pay", 0, 22.9, 31],
  ["Give every form field a label", "web", 1, 22.7, 64],
  ["Name the currency in refund errors", "pay", 2, 21.8, 26],
  ["Preload the checkout fonts", "web", 1, 21.1, 22],
  ["Split the invoice renderer", "pay", 0, 20.2, 95],
  ["Remove moment from the bundle", "web", 2, 19.5, 73],
  ["Validate IBANs before saving", "pay", 0, 17.6, 41],
  ["Update dependencies", "pay", 1, 15.9, 38],
  ["Find flaky tests of the ledger", "pay", 0, 14.8, 112],
  ["Cache the exchange rates for an hour", "pay", 2, 14.1, 35],
  ["Show delivery dates in the visitor's language", "web", 1, 13.2, 57],
  ["Delete expired carts at night", "web", 2, 12.6, 29],
  ["Explain why a card was refused", "pay", 0, 11.9, 66],
  ["Type the webhook payloads", "pay", 1, 10.7, 84],
  ["Drop support for API version 1", "pay", 2, 10.2, 118],
  ["Lazy-load the map of stores", "web", 0, 8.6, 33],
  ["Test the tax rules of Switzerland", "pay", 1, 7.8, 46],
  [
    "Compress product photos on upload",
    "web",
    0,
    6.9,
    52,
    "sharp could not be built on this image: vips is missing.",
    "setup",
  ],
  [
    "Move the image tests to sharp",
    "web",
    2,
    6.2,
    9,
    "sharp could not be built on this image: vips is missing.",
    "setup",
  ],
  [
    "Read orientation from photos",
    "web",
    0,
    5.4,
    8,
    "sharp could not be built on this image: vips is missing.",
    "setup",
  ],
  [
    "Rewrite the price formatter",
    "web",
    1,
    4.6,
    240,
    "The time limit of 4 hours was reached.",
    "time_limit",
  ],
  ["Log slow queries with their plan", "pay", 2, 3.7, 44],
  ["Sort disputes by deadline", "pay", 0, 2.9, 37],
];
for (const [i, [title, where, m, hours, long, error, cause]] of day.entries()) {
  const project = where === "pay" ? payments : storefront;
  const by = [careful, codex, small][i % 3]!;
  const r = await begin([olivia, mateo, priya][i % 3]!, project, title, `${title}.`, {
    agentId: by.id,
    on: [builder, second, third][m]!,
  });
  const from = hours * 60;
  const to = Math.max(from - long, 3);
  await emit(r, [...preparing, run("pnpm test", testOutput), say(`${title}.`)], from, to);
  const file = `src/${title.split(" ")[1]!.toLowerCase()}.ts`;
  if (error) await end(r, "", null, error, cause);
  else {
    await end(r, `${title}. Covered by tests.`, [file]);
    await observe(r, [...passed, reviewed], [file]);
    if (i % 5 !== 4) await observe(r, [], [file], "merged");
  }
  await age(r, from, to);
  await sql`update change set merged_at = ${minutes(to - 2).toISOString()} where job_id = ${r.jobId} and merged_at is not null`;
  if (error) continue;
  await spend(
    r,
    project,
    by.model,
    long * 21_000,
    long * 420,
    by.model === small.model ? null : long * 31_000,
    to,
  );
}

// Six weeks of model calls: quieter on weekends, and the GPUs have no price.
for (let day = 44; day >= 0; day--) {
  const weekend = [0, 6].includes(minutes(day * 1440).getUTCDay());
  for (const [i, h] of history.entries()) {
    if ((day * 7 + i * 5) % (weekend ? 6 : 3)) continue;
    const size = 900_000 + ((day * 7919 + i * 104_729) % 4_100_000);
    await spend(
      h,
      h.project,
      h.by.model,
      size,
      Math.round(size / 45),
      h.by.model === small.model
        ? null
        : Math.round(size * (h.by.model === careful.model ? 1.9 : 0.8)),
      day * 1440 + 30,
    );
  }
}

const refund = await begin(
  olivia,
  payments,
  "Allow partial refunds",
  "A refund gives back the whole payment today. Let the API take an amount. Two refunds at the same time must never give back more than was paid.",
);
await emit(
  refund,
  refundWork.filter(([type]) => type !== "checkpoint"),
  96,
  62,
);
await end(refund, refundSummary, refundFiles);
await changed(refund, refundChange());
await observe(refund, [...passed, reviewed], refundFiles);
await decideChange(hub, await load(people[3]!), refund.jobId, head(refund), "approve");
await age(refund, 97, 61);
await spend(refund, payments, careful.model, 1_840_000, 31_200, 2_410_000);

const flaky = await begin(
  mateo,
  storefront,
  "Keep the cart when the session renews",
  "The cart empties when the session cookie rotates. Keep it.",
  { agentId: codex.id },
);
await emit(
  flaky,
  [
    ...preparing,
    say("The cart is keyed by the session ID, which changes on renewal."),
    edit(["app/cart/store.ts", 34, 19], ["app/session.ts", 8, 2]),
  ],
  300,
  250,
);
await end(flaky, "The cart is keyed by the visitor, not the session.", [
  "app/cart/store.ts",
  "app/session.ts",
]);
await changed(flaky, cartChange());
await observe(
  flaky,
  [
    check("test", "failure", "2 of 418 tests failed"),
    check("lint", "success"),
    {
      kind: "review",
      name: "mateo-l",
      conclusion: "failure",
      url: null,
      detail: "Guests lose the cart too.",
    },
  ],
  ["app/cart/store.ts", "app/session.ts"],
);
await age(flaky, 305, 240);

const pending = await begin(
  priya,
  payments,
  "Reject expired cards before the charge",
  "Check the expiry date before we call the processor.",
  { agentId: codex.id },
);
await emit(
  pending,
  [
    ...preparing,
    say("Added the check in front of the processor call."),
    edit(["src/charge.ts", 12, 1]),
  ],
  40,
  28,
);
await end(pending, "Expired cards answer `402` without a call to the processor.", [
  "src/charge.ts",
]);
await changed(pending, chargeChange());
await observe(pending, [check("test", "pending"), check("lint", "success")], ["src/charge.ts"]);
await age(pending, 41, 27);

const broken = await begin(
  olivia,
  infra,
  "Upgrade the ingress controller",
  "Move to the current major version.",
  { on: vault, agentId: guarded.id },
);
await emit(
  broken,
  [
    ...preparing,
    run("terraform plan", "Error: the provider does not support this resource type", 1),
    ["error", { message: "The model endpoint answered 529 five times.", retryable: true }],
  ],
  190,
  170,
);
await end(broken, "", null, "The model endpoint answered 529 five times. Try again later.");
await age(broken, 191, 169);

const nothing = await begin(
  olivia,
  payments,
  "Look for unused feature flags",
  "List flags nobody reads, and change nothing.",
  { agentId: small.id },
);
await emit(nothing, [...preparing, run("rg -n 'flag\\(' src | wc -l", "148")], 420, 410);
await end(nothing, "Three flags are never read: `old_checkout`, `beta_tax`, `fast_path`.", null);
await age(nothing, 421, 409);

const wrong = await begin(priya, storefront, "Rewrite the search page", "Rewrite it.", {
  agentId: codex.id,
});
await emit(wrong, [...preparing, say("Starting with the query parser.")], 500, 498);
await cancelJob(hub, priya, wrong.jobId);
await end(wrong, "", null, "Canceled.");
await age(wrong, 501, 497);

/** Ten thousand events, to prove the transcript stays smooth. */
const long = await begin(
  mateo,
  payments,
  "Move 312 handlers to the new router",
  "Move every handler of src/http to the new router, one at a time, with its tests.",
  { agentId: codex.id },
);
const marathon: Line[] = [...preparing];
for (let n = 1; marathon.length < 10_000; n++) {
  const file = `src/http/${["orders", "payouts", "disputes", "customers"][n % 4]}/handler-${n}.ts`;
  marathon.push(
    think(`Handler ${n} reads the body twice. The new router gives a parsed one.`),
    tool("Read", { file_path: file }, `export const handler${n} = …`),
    edit([file, 14 + (n % 30), 9 + (n % 12)]),
    run(
      `pnpm vitest run ${file.replace(".ts", ".test.ts")}`,
      n % 17
        ? ` Tests  ${3 + (n % 9)} passed`
        : " ✗ answers 404 for a missing order\n   expected 500 to be 404",
      n % 17 ? 0 : 1,
    ),
    say(
      n % 17
        ? `Handler ${n} moved.`
        : `Handler ${n} answered \`500\` for a missing order. I'll map the error first.\n\n1. Read the error class\n2. Map it to a status\n3. Run the test again`,
    ),
  );
}
await emit(long, marathon.slice(0, 10_000), 420, 1);
await changed(long, handlerChange(24));
await age(long, 425, 1);
await spend(long, payments, codex.model, 4_200_000, 61_000, 4_100_000);

const asks = await begin(
  olivia,
  payments,
  "Rotate the signing keys",
  "Rotate the webhook signing keys and keep the old ones valid for a week.",
);
await emit(
  asks,
  [
    ...preparing,
    say(
      "The old key stays in `keys.previous` for seven days. I need to run the migration to test this against real rows.",
    ),
    edit(["src/keys/rotate.ts", 58, 0, "add"]),
    [
      "request",
      {
        requestId: "ask-1",
        kind: "permission",
        title: "pnpm db:migrate --to 0042_signing_keys",
        detail: "It writes to the development database outside the workspace.",
        action: { kind: "command", request: "pnpm db:migrate --to 0042_signing_keys" },
        options: [
          { id: "accept", label: "Allow once" },
          { id: "acceptForSession", label: "Allow for this session" },
          { id: "decline", label: "Decline" },
        ],
      },
    ],
  ],
  14,
  6,
);
await age(asks, 15, 6);

const question = await begin(
  olivia,
  infra,
  "Set up log retention",
  "Keep logs as long as we must, and no longer.",
  { on: vault, agentId: guarded.id },
);
await emit(
  question,
  [
    ...preparing,
    [
      "request",
      {
        requestId: "ask-2.1",
        kind: "question",
        title: "How long should access logs stay?",
        detail:
          "- 90 days: what the policy document names\n- 180 days: what the contract with Contoso asks",
        options: [
          { id: "0", label: "90 days" },
          { id: "1", label: "180 days" },
        ],
      },
    ],
  ],
  34,
  22,
);
await age(question, 35, 22);

const pair = await begin(
  priya,
  storefront,
  "Pair on the new checkout",
  "Let's build the new checkout together.",
  { agentId: careful.id, interactive: true, on: second },
);
await emit(
  pair,
  [
    ...preparing,
    say("The three steps render. Which payment methods come first?"),
    ["status", { phase: "idle" }],
  ],
  50,
  12,
);
await age(pair, 51, 12);

/** What the hub writes down while a person works in the job's workspace. */
const inWorkspace = (who: Person, r: Run, deeds: (Line | [string, object])[], ago: number) =>
  write(hub, organizationId, async (w) => {
    const by = { id: who.userId, name: who.name };
    const row = await lockJob(w.tx, organizationId, r.jobId);
    await log(
      w,
      row,
      deeds.map(([name, input]) =>
        name === "person_message"
          ? { type: name, data: { ...input, by }, at: minutes(ago) }
          : {
              type: "tool" as const,
              data: { itemId: id(), name, input, status: "completed", by },
              at: minutes(ago),
            },
      ),
    );
  });
await inWorkspace(
  priya,
  pair,
  [
    ["terminal.open", {}],
    ["projects.writeFile", { path: "app/checkout/steps.tsx" }],
    ["projects.writeFile", { path: "app/checkout/steps.tsx" }],
    ["runtime-request.respond", { decision: "acceptForSession" }],
    [
      "person_message",
      { text: "Cards first, then invoices. See the sketch.", attachments: ["checkout-sketch.png"] },
    ],
  ],
  9,
);
await emit(
  pair,
  [say("Cards first. I'll build that step now."), ["status", { phase: "idle" }]],
  7,
  6,
);
await age(pair, 51, 6);

const busy = await begin(
  olivia,
  storefront,
  "Load product images lazily",
  "Images below the fold load too early.",
  { on: second, agentId: codex.id },
);
await emit(
  busy,
  [...preparing, say("I'll measure first."), run("pnpm build", "✓ built in 4.21s")],
  4,
  1,
);
await messageJob(hub, olivia, busy.jobId, "Keep the hero image eager, please.");
await emit(busy, [
  ["undelivered", { input: 1, message: "Could not reach the agent: its session restarted." }],
]);
await age(busy, 5, 0);

for (const [i, title] of [
  "Describe every error of the API",
  "Test the invoice numbers of 2027",
  "Rename the settlement tables",
  "Find dead links in the help pages",
].entries()) {
  const r = await begin(
    [mateo, priya][i % 2]!,
    i === 3 ? storefront : payments,
    title,
    `${title}.`,
    {
      agentId: codex.id,
      on: third,
    },
  );
  await emit(r, [...preparing, say("Reading what is there first.")], 21 - i, 9);
  await end(r, "", null, "OpenAI: too many requests.", "rate_limit");
  await sql`update attempt set created_at = ${minutes(21 - i).toISOString()}, started_at = ${minutes(20.5 - i).toISOString()},
    ended_at = ${minutes(8).toISOString()} where job_id = ${r.jobId}`;
  await sql`update job set created_at = ${minutes(21 - i).toISOString()} where id = ${r.jobId}`;
}

await reportFailure(
  hub.db,
  config,
  { organizationId, kind: "model", key: openai },
  {
    cause: "rate_limit",
    text: "OpenAI: too many requests.",
    until: new Date(Date.now() + 45 * 60_000),
  },
);

const queued = async (who: Person, where: { id: string }, title: string) =>
  (await startJob(hub, who, { projectId: where.id, title, task: `${title}.` })).job.id;
await queued(mateo, payments, "Export disputes as CSV");
await queued(priya, storefront, "Write the empty state of the wishlist");
const held = await queued(olivia, payments, "Drop the unused audit columns");
await holdJob(hub, olivia, held);
await setNode(hub, olivia, vault.row.id, "drain");
await sql`update machine set last_seen_at = ${minutes(60 * 26).toISOString()},
  last_error = jsonb_build_object('message', 'Docker is not running.', 'at', ${minutes(60 * 26).toISOString()}::text) where id = ${old.row.id}`;
await sql`update change set updated_at = ${minutes(60).toISOString()} where job_id = ${refund.jobId}`;

await createToken(hub, mateo, {
  name: "Mateo's laptop",
  service: false,
  scopes: ["jobs:read"],
  projectIds: null,
});
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
await createToken(hub, olivia, {
  name: "Command line",
  service: false,
  scopes: ["jobs:read", "jobs:write"],
  projectIds: null,
  expiresAt: inDays(90),
});
const editor = await createToken(hub, olivia, {
  name: "Editor (MCP)",
  service: false,
  scopes: ["jobs:read", "jobs:write"],
  projectIds: [payments.id],
  expiresAt: inDays(30),
});
await sql`update api_token set last_used_at = ${minutes(130).toISOString()} where id = ${editor.id}`;
await createToken(hub, olivia, {
  name: "Release pipeline",
  service: true,
  scopes: ["jobs:read", "jobs:write"],
  projectIds: [payments.id, storefront.id],
  expiresAt: inDays(365),
});
await invite(hub, olivia, { email: "noor@example.test", role: "member" });
await invite(hub, olivia, { email: "sam@example.test", role: "viewer" });
for (const [title, cron, enabled] of [
  ["Update dependencies", "0 6 * * 1", true],
  ["Look for flaky tests", "30 2 * * 1-5", true],
  ["Check the API documentation", "0 9 1 * *", false],
] as const)
  await saveSchedule(hub, olivia, {
    projectId: payments.id,
    title,
    task: `${title}. Open one pull request, or none when there is nothing to do.`,
    agentId: null,
    cron,
    timeZone: "Europe/Berlin",
    enabled,
  });
await sql`update schedule set last_run_at = ${minutes(60 * 21).toISOString()}, last_job_id = ${flaky.jobId} where title = 'Look for flaky tests'`;
await sql`update schedule set skipped = 2, problem = 'Its last run has not finished.',
  last_run_at = ${minutes(60 * 24 * 15).toISOString()} where title = 'Update dependencies'`;
await putProjectSecret(hub, olivia, payments.id, "NPM_TOKEN", {
  value: "synthetic",
  scope: "setup",
});
await putProjectSecret(hub, olivia, payments.id, "DOCS_TOKEN", {
  value: "synthetic",
  scope: "agent",
});
await saveEnvironment(hub, olivia, payments.id, {
  services: [{ kind: "postgres" }, { kind: "redis" }],
  mcpServers: {
    docs: {
      url: "https://docs.example.test/mcp",
      headers: { authorization: "Bearer ${DOCS_TOKEN}" },
    },
  },
  skills: [
    { name: "ledger", text: "Every booking has two sides. Check both before you write one." },
  ],
});
await createBudget(hub, olivia, {
  projectId: null,
  period: "day",
  limitMicroUsd: null,
  limitTokens: 90_000_000,
});
await createBudget(hub, olivia, {
  projectId: payments.id,
  period: "month",
  limitMicroUsd: 600_000_000,
  limitTokens: null,
});
await createBudget(hub, olivia, {
  projectId: infra.id,
  period: "month",
  limitMicroUsd: 25_000_000,
  limitTokens: null,
});
// Enrolling asks a Lictory server, and there is none here.
const lictoryId = newId("lic");
const lictorySecret = await hub.db.transaction((tx) =>
  storeSecret(tx, config, organizationId, `lictory:${lictoryId}`, "synthetic"),
);
await hub.db.insert(link).values({
  id: lictoryId,
  organizationId,
  kind: "lictory",
  name: "Northwind",
  config: {
    url: "https://lictory.example.test",
    runnerId: "runner-synthetic",
    runnerName: "Shift",
    organizationId: "org-synthetic",
    organizationName: "Northwind",
    repositories: ["git.example.test/northwind/*"],
    connectedBy: null,
    lastSeenAt: new Date().toISOString(),
  },
  secretId: lictorySecret,
  problem: null,
});

// A machine that updates takes no job, so it starts only now.
second.report.updating = "0.3.0";
await sql`update machine set machine = ${JSON.stringify(second.report)}::text::jsonb where id = ${second.row.id}`;

console.log(
  `Seeded Northwind. Sign in as olivia@example.test with ${process.env.SEED_PASSWORD ? "SEED_PASSWORD" : password}.`,
);
console.log(
  JSON.stringify({
    refund: refund.jobId,
    long: long.jobId,
    asks: asks.jobId,
    pair: pair.jobId,
    busy: busy.jobId,
    flaky: flaky.jobId,
    payments: payments.id,
    storefront: storefront.id,
    infra: infra.id,
  }),
);

// ---------------------------------------------------------------------- live

if (process.argv.includes("--live")) {
  let on = true;
  process.once("SIGINT", () => (on = false)).once("SIGTERM", () => (on = false));
  const runs = [long, busy, asks, question, pair];
  for (let tick = 0; on; tick++) {
    if (tick % 8 === 0)
      for (const n of [builder, second, third, vault, waiting])
        await heartbeat(hub, n.row, {
          machine: n.report,
          attempts: runs
            .filter((r) => r.on === n)
            .map(({ attemptId, leaseToken }) => ({ attemptId, leaseToken })),
          lastError: null,
        });
    if (tick % 8 === 0)
      await sql`update connection set config = jsonb_set(config, '{lastSeenAt}', to_jsonb(${new Date().toISOString()}::text)) where id = ${lictoryId}`;
    for (const r of [long, busy])
      await emit(r, [
        run(`pnpm vitest run src/live-${tick}.test.ts`, ` Tests  ${tick % 9} passed`),
        say(`Step ${tick} is done.`),
      ]).catch(
        // Someone canceled it from the console. The others go on.
        (error: unknown) => console.log(String(error)),
      );
    await sleep(2000);
  }
}
await hub.bus.close();
await connection.close();
