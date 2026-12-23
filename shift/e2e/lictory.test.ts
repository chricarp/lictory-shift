import { connect } from "@lictory/shift-hub/lictory/connections";
import { server } from "@lictory/shift-hub/test/lictory";
import { job as jobs, profile } from "@lictory/shift-hub/db/schema";
import { eq } from "drizzle-orm";
import { afterAll, expect, test } from "vitest";
import { openFactory, script, until } from "./world.ts";

// Lictory itself is played by a server that knows its protocol. Everything of Shift is real.
const factory = await openFactory(30, { SHIFT_PARK_SECONDS: "2" });
const { hub, org } = factory;
const lictory = await server();
afterAll(() => lictory.close());

test("an agent works with Lictory's tools, asks a person there and ends when Lictory says so", async () => {
  await factory.node("node-1");
  await hub.db
    .update(profile)
    .set({
      command: [process.execPath, new URL("agent.mjs", import.meta.url).pathname, "--http-tools"],
    })
    .where(eq(profile.id, org.profileId));
  Object.assign(lictory.task, {
    agent: { ...lictory.task.agent, fleetAgentId: org.profileId },
    // Without a repository there is still a place to work.
    repository: null,
    prompt: script([
      { write: "draft.txt", text: "{attempt}\n" },
      { use: "lictory", tool: "get_work_item", with: { key: "PAY-1" } },
      { reveal: "LICTORY_TOOLS_KEY" },
      { say: "I asked." },
    ]),
  });
  lictory.waitingOnAnswer = true;
  await connect(hub, org.owner, { url: lictory.url, token: lictory.token, repositories: [] });

  const id = await until("the session to become a job", async () => {
    const [row] = await hub.db
      .select({ id: jobs.id })
      .from(jobs)
      .where(eq(jobs.organizationId, org.organizationId));
    return row?.id;
  });
  await until("the agent to be parked", async () => {
    const job = await factory.job(id);
    return job.state === "waiting" && job.attempts[0]!.state === "released";
  });
  expect(lictory.tools).toMatchObject([{ token: lictory.task.lictory.token, method: "POST" }]);
  expect(lictory.tools[0]!.body).toContain("get_work_item");
  await until("Lictory to hear that it waits", () =>
    lictory.events.some((e) => e.data.phase === "awaiting_message"),
  );
  expect(JSON.stringify(await factory.events(id))).not.toMatch(/shiftlictory_\w/);

  lictory.waitingOnAnswer = false;
  lictory.inputs = [
    {
      seq: 1,
      kind: "approval_answer",
      data: {
        requestId: "question:q1",
        decision: "answer",
        title: "Which one?",
        note: `The second. ${script([{ run: "cat draft.txt" }, { say: "Done." }])}`,
        byName: "Ada",
      },
    },
  ];
  await until("Lictory to hear the end", () => lictory.completions.length > 0);
  expect(lictory.completions).toMatchObject([
    { outcome: "completed", summary: expect.stringContaining("Done.") },
  ]);
  const said = lictory.events.filter((e) => e.type === "message").map((e) => String(e.data.text));
  // What the first attempt wrote was there for the second.
  expect(said).toEqual(expect.arrayContaining([expect.stringMatching(/^att\w/)]));
  expect(lictory.invalid).toEqual([]);
});
