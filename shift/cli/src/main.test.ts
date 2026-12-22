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

const { hub, app } = await openWorld();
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
const full = await token(["jobs:read", "jobs:write", "fleet:read"]);

function cli(args: string[], env: Record<string, string> = {}, input?: string) {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("./main.ts", import.meta.url)), ...args],
    { env: { ...process.env, NO_COLOR: "1", SHIFT_URL: url, SHIFT_TOKEN: full, ...env } },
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

test("starts a job, follows it, answers it and ends with its result", async () => {
  const following = cli(
    ["start", "Fix the rounding", "--once", "k", "--watch"],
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
  expect(await cli(["answer", "pay-1", "yes"])).toMatchObject({ code: 0 });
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
  expect(code).toBe(1);
  expect(err).not.toContain("at ");
});

async function claimSoon() {
  for (;;) {
    const given = await claim(hub, node);
    if (given) return given;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
