import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { answerRequest, finishJob, messageJob } from "@lictory/shift-hub/domain/jobs";
import { listRequests } from "@lictory/shift-hub/domain/views";
import { beforeAll, expect, test } from "vitest";
import { openFactory, script, until } from "./world.ts";

const factory = await openFactory(30);
const { hub, org } = factory;
beforeAll(async () => {
  await factory.node("node-1", {
    SHIFT_NODE_PASS_ENV: "PARTNER_TOKEN",
    PARTNER_TOKEN: "partner-token-0123456789",
  });
}, 60_000);
const ended = (id: string) =>
  until(
    "the job to end",
    async () => {
      const job = await factory.job(id);
      return ["completed", "failed", "canceled"].includes(job.state) && job;
    },
    60_000,
  );

test("a job runs from start to a pushed branch, with what the agent left uncommitted", async () => {
  const { id } = await factory.start([
    { write: "rounding.txt", text: "half even\n" },
    { commit: "Round half to even" },
    { write: "notes.txt", text: "left behind\n" },
    { reveal: "PARTNER_TOKEN" },
    { say: "Totals now add up." },
  ]);
  const job = await ended(id);
  expect(job).toMatchObject({ state: "completed", summary: expect.stringContaining("Totals now") });
  const { branch } = job.change;
  expect(factory.file(branch, "rounding.txt")).toBe("half even");
  expect(factory.file(branch, "notes.txt")).toBe("left behind");
  expect(factory.git("log", "--format=%an", `main..${branch}`).split("\n")).toHaveLength(2);
  expect(factory.git("rev-parse", "main")).toBe(factory.git("merge-base", "main", branch));

  const events = await factory.events(id);
  expect(events.map((e) => e.type)).toEqual(
    expect.arrayContaining(["message", "checkpoint", "status"]),
  );
  expect(JSON.stringify(events)).not.toContain("partner-token-0123456789");
  expect(events.some((e) => JSON.stringify(e.data).includes("[redacted]"))).toBe(true);
  await until("the engine to end", () => factory.engines().length === 0);
});

test("a job that changes nothing pushes nothing", async () => {
  const { id } = await factory.start([{ say: "Nothing to do." }]);
  const job = await ended(id);
  expect(job.state).toBe("completed");
  expect(factory.git("branch", "--list", job.change.branch)).toBe("");
});

test("a permission request waits for a person, and the answer reaches the agent", async () => {
  const pool = [
    { request: "echo allowed > allowed.txt", answer: "approve" as const },
    { request: "echo denied > denied.txt", answer: "deny" as const },
  ];
  const { id } = await factory.start(pool.map(({ request }) => ({ request })));
  for (const { request, answer } of pool) {
    const open = await until(`the request to run ${request}`, async () =>
      (await listRequests(hub, org.owner)).find((r) => r.jobId === id && r.title.includes(request)),
    );
    expect((await factory.job(id)).state).toBe("waiting");
    await answerRequest(hub, org.owner, open.id, { decision: answer });
  }
  const job = await ended(id);
  expect(job.state).toBe("completed");
  expect(factory.file(job.change.branch, "allowed.txt")).toBe("allowed");
  expect(() => factory.file(job.change.branch, "denied.txt")).toThrow();
  // The engine sends a step's output only when asked, and its end must not depend on that.
  const steps = (await factory.events(id)).filter((e) => e.type === "command" || e.type === "tool");
  const last = new Map(steps.map((e) => [e.data.itemId, e.data]));
  expect([...last.values()].map((d) => [d.status, String(d.output).trim()])).toEqual([
    ["completed", "Nothing ran."],
    ["failed", "Nothing ran."],
  ]);
});

test("a message sent while the agent works reaches it before the job ends", async () => {
  const gate = join(factory.dir, "go-on");
  const { id } = await factory.start([{ write: "first.txt", text: "1\n" }, { hold: gate }]);
  await until(
    "the first file",
    async () =>
      (await factory.job(id)).state === "running" &&
      factory.git("for-each-ref", `refs/lictory-shift/${id}`),
  );
  await messageJob(
    hub,
    org.owner,
    id,
    `Also this.\n\n${script([{ write: "second.txt", text: "2\n" }])}`,
  );
  writeFileSync(gate, "");
  const job = await ended(id);
  expect(job).toMatchObject({ state: "completed", attempts: [{ generation: 1 }] });
  expect(factory.file(job.change.branch, "first.txt")).toBe("1");
  expect(factory.file(job.change.branch, "second.txt")).toBe("2");
});

test("an interactive job waits between turns until a person finishes it", async () => {
  const { id } = await factory.start([{ write: "a.txt", text: "a\n" }], { interactive: true });
  const waiting = () =>
    until("the job to wait", async () => (await factory.job(id)).state === "waiting");
  await waiting();
  await messageJob(hub, org.owner, id, script([{ write: "b.txt", text: "b\n" }]));
  await until(
    "the second turn",
    async () =>
      (await factory.events(id)).filter((e) => e.type === "status" && e.data.phase === "idle")
        .length === 2,
  );
  await waiting();
  await finishJob(hub, org.owner, id);
  const job = await ended(id);
  expect(job.state).toBe("completed");
  expect(factory.file(job.change.branch, "a.txt")).toBe("a");
  expect(factory.file(job.change.branch, "b.txt")).toBe("b");
});
