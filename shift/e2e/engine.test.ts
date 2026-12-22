import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { answerRequest } from "@lictory/shift-hub/domain/jobs";
import { createProfile } from "@lictory/shift-hub/domain/models";
import { listRequests } from "@lictory/shift-hub/domain/views";
import { profile } from "@lictory/shift-hub/db/schema";
import { eq } from "drizzle-orm";
import { beforeAll, expect, test } from "vitest";
import { openFactory, script, until } from "./world.ts";

const factory = await openFactory(30);
const { hub, org, dir } = factory;
const agent = fileURLToPath(new URL("agent.mjs", import.meta.url));

/** Another harness than the lead's, as the node finds it: a program on its path. */
const bin = join(dir, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "copilot"), `#!/bin/sh\nexec ${process.execPath} ${agent} "$@"\n`);
chmodSync(join(bin, "copilot"), 0o755);

beforeAll(async () => {
  await factory.node("node-1", { PATH: `${bin}:${process.env.PATH}` });
  const helper = await createProfile(hub, org.owner, {
    name: "Reviewer",
    harness: "copilot",
    connectionId: null,
    model: null,
  });
  await hub.db
    .update(profile)
    .set({ helpers: [helper], runtimeMode: "auto-accept-edits" })
    .where(eq(profile.id, org.profileId));
}, 60_000);
const ended = (id: string) =>
  until("the job to end", async () => {
    const job = await factory.job(id);
    return ["completed", "failed", "canceled"].includes(job.state) && job;
  });
const delegate = (steps: object[], more: object = {}) => ({
  call: "delegate_task",
  with: {
    task: `Help.\n\n${script(steps)}`,
    target: { providerInstanceId: "helper1", model: "default" },
    mode: "async",
    ...more,
  },
});

test("a lead hands work to a helper of another harness, and the job is over when both are", async () => {
  const go = join(dir, "go");
  const { id } = await factory.start([
    delegate([
      { hold: go },
      { request: "echo reviewed > review.txt" },
      { say: "The helper is done." },
    ]),
    { write: "lead.txt", text: "lead" },
    { say: "Handed over." },
  ]);
  // The lead's turn is over long before the helper's.
  await until(
    "the lead to finish its turn",
    async () => JSON.stringify(await factory.events(id)).includes("Handed over."),
    20_000,
  );
  await new Promise((resolve) => setTimeout(resolve, 3000));
  expect((await factory.job(id)).state).toBe("running");
  writeFileSync(go, "");
  const open = await until(
    "the helper's request",
    async () => (await listRequests(hub, org.owner)).find((r) => r.jobId === id),
    15_000,
  );
  await answerRequest(hub, org.owner, open.id, { decision: "approve" });
  const job = await ended(id);
  expect(job.state).toBe("completed");
  expect(factory.file(job.change.branch, "review.txt")).toBe("reviewed");
  expect(factory.file(job.change.branch, "lead.txt")).toBe("lead");
  const events = await factory.events(id);
  const by = (words: string) =>
    events.find((e) => e.type === "message" && JSON.stringify(e.data).includes(words))!.data.agent;
  expect(by("The helper is done.")).toMatchObject({ name: "Reviewer" });
  expect(by("Handed over.")).toBeUndefined();
  expect(events.find((e) => e.type === "request")!.data.agent).toMatchObject({ name: "Reviewer" });
  expect(events.find((e) => e.type === "subagent")!.data).toMatchObject({ name: "Reviewer" });
});

test("the agent sees only the tools that work here", async () => {
  const { id } = await factory.start([
    { tools: true },
    { call: "tool_search", with: { query: "schedule a task, request a secret, open a thread" } },
    { call: "schedule_task", with: { prompt: "x" } },
    { call: "tool_call", with: { name: "request_secret", arguments: { label: "x", reason: "x" } } },
  ]);
  await ended(id);
  const said = JSON.stringify((await factory.events(id)).filter((e) => e.type === "message"));
  expect(said).toContain("delegate_task");
  expect(said).not.toMatch(/t3_thread_launch|link_pull_request|Scheduled/);
  expect(said).toMatch(/schedule_task: (refused|.*not found|.*unknown)/i);
});
