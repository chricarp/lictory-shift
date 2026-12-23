import { nodeEventData, type NodeEventType, wholeRequest } from "@lictory/shift-contracts/events";
import { expect, test } from "vitest";
import type { Run, StreamItem, TurnItem } from "./protocol.ts";
import { answerTo, Transcript } from "./transcript.ts";

type Fields = Partial<TurnItem> & Record<string, unknown>;
const item = (type: TurnItem["type"], fields: Fields): TurnItem =>
  ({
    id: `item-${type}`,
    runId: "r",
    ordinal: 1,
    status: "completed",
    title: null,
    type,
    ...fields,
  }) as TurnItem;
const event = (type: string, payload: unknown): StreamItem => ({
  kind: "event",
  sequence: 1,
  event: { type, payload },
});
const update = (payload: TurnItem) => event("turn-item.updated", payload);
const snapshot = (turnItems: TurnItem[], runs: Run[] = []): StreamItem => ({
  kind: "snapshot",
  snapshotSequence: 1,
  projection: { runs, turnItems, runtimeRequests: [], providerTurns: [], providerThreads: [] },
});

function open(
  whole: (id: string) => Promise<TurnItem | null> = async () => Promise.reject(new Error("away")),
  resumed = false,
) {
  const log: { type: NodeEventType; data: Record<string, unknown> }[] = [];
  const refused: string[] = [];
  const saved: number[] = [];
  const transcript = new Transcript(
    {
      checkpoint: () => {
        saved.push(log.length);
      },
      workspace: "/shift/workspace",
      partial: (text) => text,
      item: whole,
      changed: () => {},
      helper: (id) => (id === "helper1" ? "Reviewer" : undefined),
      refuse: (id, _, questions = []) => void refused.push(id, ...questions.map((q) => q.id)),
      emit(type, data) {
        if (type === "request" && !wholeRequest(data)) return false;
        // What the hub would refuse is a bug here.
        nodeEventData[type].parse(data);
        log.push({ type, data });
        return true;
      },
    },
    resumed,
  );
  return { transcript, log, refused, saved };
}

test("a new connection repeats nothing, and brings what was missed", () => {
  const { transcript, log } = open();
  const first = item("assistant_message", { id: "a", text: "One", streaming: false });
  transcript.read(update(first));
  const second = item("assistant_message", { id: "b", ordinal: 2, text: "Two", streaming: false });
  transcript.read(snapshot([first, second]));
  transcript.read(update(second));
  expect(log.map((e) => e.data.text)).toEqual(["One", "Two"]);
  // A late update of an earlier message is not the summary.
  transcript.read(update({ ...first, text: "One, again" } as TurnItem));
  expect(transcript.summary).toBe("Two");
});

test("long text is kept whole, in parts", () => {
  const { transcript, log } = open();
  const text = Array.from({ length: 9000 }, (_, i) => `word${i}`).join(" ");
  transcript.read(update(item("assistant_message", { text, streaming: false })));
  expect(log.length).toBeGreaterThan(1);
  expect(log.map((e) => e.data.text).join("")).toBe(text);
  expect(new Set(log.map((e) => e.data.itemId)).size).toBe(log.length);
});

test("output the stream left out is fetched, and its absence loses only the output", async () => {
  const step = item("command_execution", { input: "make", outputOmitted: true, exitCode: 0 });
  const found = open(async () => ({ ...step, output: "built", outputOmitted: false }) as TurnItem);
  found.transcript.read(update(step));
  await found.transcript.written();
  expect(found.log).toMatchObject([
    { type: "command", data: { command: "make", output: "built", exitCode: 0 } },
  ]);
  const missing = open();
  missing.transcript.read(update(step));
  await missing.transcript.written();
  expect(missing.log).toMatchObject([
    { type: "command", data: { command: "make", status: "completed" } },
  ]);
});

test("a step that ended is over, whatever the engine answers about it", async () => {
  const step = item("command_execution", { input: "make", outputOmitted: true });
  const answers = [null, { item: step }, { ...step, status: "running" }] as (TurnItem | null)[];
  for (const answer of answers) {
    const { transcript, log } = open(async () => answer);
    transcript.read(update({ ...step, status: "running" } as TurnItem));
    transcript.read(update(step));
    await transcript.written();
    expect(log.map((e) => e.data.status)).toEqual(["running", "completed"]);
  }
});

test("a tool the stream shows only at its end was called first", () => {
  const { transcript, log } = open();
  const search = item("file_search", { pattern: "refund", results: [1, 2] });
  transcript.read(update(search));
  transcript.read(update(search));
  expect(log.map((e) => [e.data.status, e.data.output])).toEqual([
    ["running", undefined],
    ["completed", "2 results"],
  ]);
});

test("text is partial until its message is whole", () => {
  const { transcript, log } = open();
  const message = { id: "a", text: "One", streaming: true };
  transcript.read(update(item("assistant_message", { ...message, status: "running" })));
  transcript.read(update(item("assistant_message", { ...message, streaming: false })));
  expect(log.map((e) => e.data.partial)).toEqual([true, undefined]);
});

test("changed files carry the lines the engine knows, and no number it does not", async () => {
  const change = item("file_change", { fileName: "/shift/workspace/a.ts", operation: "edit" });
  const patch = "--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,3 @@\n x\n-old\n+new\n+more\n";
  const written = async (whole: Partial<TurnItem> & Record<string, unknown>) => {
    const { transcript, log } = open(async () => ({ ...change, ...whole }) as TurnItem);
    transcript.read(update(change));
    await transcript.written();
    return log[0]!.data;
  };
  const files = async (whole: Parameters<typeof written>[0]) => (await written(whole)).files;
  expect(await files({ diffStr: patch })).toEqual([
    { path: "a.ts", kind: "modify", additions: 2, deletions: 1 },
  ]);
  expect(await files({ diffStr: "The file was updated." })).toEqual([
    { path: "a.ts", kind: "modify" },
  ]);
  // The diff names the files as the list does, and leaves out what does not fit.
  expect((await written({ diffStr: patch })).diff).toMatch(/^diff --git a\/a.ts b\/a.ts\n@@ -1,2 /);
  const long = `@@ -0,0 +1 @@\n+${'"'.repeat(6000)}\n`;
  const large = await written({ diffStr: long });
  expect(large.diff).toBeUndefined();
  expect(large.files).toMatchObject([{ additions: 1, deletions: 0 }]);
  const changes = [
    { operation: "update", path: "b.ts", oldPath: "a.ts" },
    { operation: "add", path: "c.ts" },
  ];
  expect(await files({ changes, diffStr: patch.replace("+++ b/a.ts", "+++ b/b.ts") })).toEqual([
    { path: "b.ts", kind: "rename", additions: 2, deletions: 1 },
    { path: "c.ts", kind: "add" },
  ]);
});

test("a request is asked once and is over when the engine settles it", () => {
  const { transcript, log } = open();
  const ask = item("approval_request", {
    status: "waiting",
    requestId: "req-1",
    requestKind: "command",
    prompt: "rm -rf build",
    options: [
      { decision: "accept", label: "Allow" },
      { decision: "decline", label: "Deny" },
    ],
  });
  transcript.read(snapshot([ask]));
  transcript.read(snapshot([ask]));
  expect(log).toHaveLength(1);
  const id = String(log[0]!.data.requestId);
  expect(transcript.request(id)).toMatchObject({ engineId: "req-1" });
  transcript.read(
    event("runtime-request.updated", { id: "req-1", kind: "command", status: "cancelled" }),
  );
  expect(transcript.request(id)).toBeNull();
  // The hub hears once that nobody has to answer any more.
  expect(log.slice(1)).toEqual([{ type: "request_withdrawn", data: { requestId: id } }]);
});

test("an answer from the console is not reported as withdrawn", () => {
  const { transcript, log } = open();
  transcript.read(
    snapshot([
      item("approval_request", {
        status: "waiting",
        requestId: "req-3",
        requestKind: "command",
        prompt: "make",
      }),
    ]),
  );
  // No named rule means no session grant.
  expect(log[0]!.data.options).not.toContainEqual(
    expect.objectContaining({ id: "acceptForSession" }),
  );
  transcript.answered("req-3");
  transcript.read(
    event("runtime-request.updated", { id: "req-3", kind: "command", status: "resolved" }),
  );
  expect(log).toHaveLength(1);
  expect(transcript.request(String(log[0]!.data.requestId))).toBeNull();
});

test("questions asked together are answered one by one", () => {
  const { transcript, log } = open();
  const question = (id: string) => ({
    id,
    header: id,
    question: `${id}?`,
    options: [{ label: "Yes", description: "Do it" }],
  });
  transcript.read(
    update(
      item("user_input_request", {
        status: "waiting",
        requestId: "req-2",
        questions: [question("a"), question("b")],
      }),
    ),
  );
  expect(log.map((e) => e.data.title)).toEqual(["a?", "b?"]);
  const [first, second] = log.map((e) => transcript.request(String(e.data.requestId)));
  expect(first).toMatchObject({ kind: "question", question: { id: "a" }, engineId: "req-2" });
  expect(second).toMatchObject({ kind: "question", question: { id: "b" }, engineId: "req-2" });
});

test("tokens of all turns add up, and an unknown count is not zero", () => {
  const { transcript } = open();
  transcript.read(
    event("provider-turn.updated", { id: "t0", turnTokenUsage: { usageStatus: "unavailable" } }),
  );
  expect(transcript.usage).toBeNull();
  for (const [id, inputTokens] of [
    ["t1", 5],
    ["t1", 10],
    ["t2", 100],
  ] as const)
    transcript.read(
      event("provider-turn.updated", {
        id,
        turnTokenUsage: { usageStatus: "complete", inputTokens, outputTokens: 1 },
      }),
    );
  expect(transcript.usage).toEqual({ inputTokens: 110, outputTokens: 2, cachedInputTokens: 0 });
});

test("a person sees all of what they decide about, or is not asked", () => {
  const { transcript, log, refused } = open();
  const ask = (id: string, prompt: string) =>
    transcript.read(
      update(
        item("approval_request", {
          id,
          status: "waiting",
          requestId: `r-${id}`,
          requestKind: "command",
          prompt,
        }),
      ),
    );
  const long = `echo ${"x".repeat(20_000)} && rm -rf build`;
  ask("a", long);
  expect(log).toMatchObject([{ type: "request", data: { action: { request: long } } }]);
  ask("b", "x".repeat(100_000));
  ask("b", "x".repeat(100_000));
  expect(refused).toEqual(["r-b"]);
  expect(log.map((e) => e.type)).toEqual(["request"]);
});

test("a question nobody could read goes back to the agent, with the ones beside it", () => {
  const { transcript, log, refused } = open();
  const questions = ["short", "long"].map((id) => ({
    id,
    question: "Which one?",
    options: [{ label: "One", description: id === "long" ? "x".repeat(100_000) : "The first" }],
  }));
  const asked = update(
    item("user_input_request", { id: "a", status: "waiting", requestId: "r", questions } as never),
  );
  transcript.read(asked);
  transcript.read(asked);
  expect(refused).toEqual(["r", "short", "long"]);
  expect(log.map((e) => e.type)).toEqual(["request", "request_withdrawn"]);
  const [first, second] = log.map((e) => String(e.data.requestId));
  expect(second).toBe(first);
  expect(transcript.request(first!)).toBeNull();
});

test("a refused sign-in is said in Shift's words", () => {
  const { transcript, log } = open();
  const message = "Claude could not authenticate. Sign in, or run `claude auth login`.";
  transcript.read(update(item("error", { failure: { message, retryable: false } })));
  transcript.read(update(item("error", { id: "e2", failure: { message: "It broke." } })));
  expect(JSON.stringify(log)).not.toContain("auth login");
  expect(log).toMatchObject([
    { type: "error", data: { signInRefused: true } },
    { type: "error", data: { message: "It broke." } },
  ]);
  expect(log[1]!.data).not.toHaveProperty("signInRefused");
});

test("a turn the engine holds back is neither at work nor the last one", () => {
  const { transcript } = open();
  const failed: Run = { id: "a", ordinal: 1, status: "failed" };
  const held: Run = { id: "b", ordinal: 2, status: "queued", queueHeld: true };
  transcript.read(snapshot([], [failed, held]));
  expect(transcript.activeRun).toBeNull();
  expect(transcript.lastRun).toEqual(failed);
  // The next message lets go of it.
  transcript.read(event("run.updated", { ...held, queueHeld: false }));
  expect(transcript.activeRun?.id).toBe("b");
});
test("an approved command checkpoints once when its result arrives", () => {
  const { transcript, log, saved } = open();
  transcript.read(
    update(
      item("approval_request", {
        status: "waiting",
        requestId: "req",
        requestKind: "command",
        prompt: "make publish",
      }),
    ),
  );
  transcript.answered("req", true);
  const step = (input: string, status: TurnItem["status"]) =>
    update(item("command_execution", { id: input, input, status }));
  transcript.read(step("make publish", "running"));
  transcript.read(step("make check", "completed"));
  expect(saved).toHaveLength(0);
  transcript.read(step("make publish", "completed"));
  transcript.read(step("make publish", "completed"));
  expect(saved).toEqual([log.length]);
});

test("a question that takes several answers says so, and gets them as a list", () => {
  const { transcript, log } = open();
  const options = ["Email", "Slack", "Webhook"].map((label) => ({ label, description: label }));
  const several = { id: "q", question: "Where to?", options, multiSelect: true };
  const ask = { id: "a", status: "waiting", requestId: "r", questions: [several] };
  transcript.read(update(item("user_input_request", ask as never)));
  expect(log.at(-1)).toMatchObject({ type: "request", data: { multiple: true } });
  const given = { optionIds: ["0", "2"], text: null };
  expect(answerTo(several as never, given)).toEqual(["Email", "Webhook"]);
  expect(answerTo(several as never, { ...given, text: " Pager " })).toEqual([
    "Email",
    "Webhook",
    "Pager",
  ]);
  expect(
    answerTo({ ...several, multiSelect: false } as never, { optionIds: ["1"], text: null }),
  ).toBe("Slack");
});

test("an edit that did not work is written once, with the coding tool's reason", async () => {
  const change = item("file_change", {
    fileName: "/shift/workspace/a.ts",
    operation: "edit",
    status: "failed",
  } as never);
  const said = "<tool_use_error>String to replace not found in file.</tool_use_error>";
  const { transcript, log } = open(async () => ({ ...change, diffStr: said }) as TurnItem);
  transcript.read(update(change));
  transcript.read(update(change));
  await transcript.written();
  expect(log).toEqual([
    {
      type: "file_change",
      data: {
        files: [{ path: "a.ts", kind: "modify" }],
        failed: "String to replace not found in file.",
      },
    },
  ]);
});

test("a conversation has begun once the agent did something, whatever the engine says of its turns", () => {
  const begun = (...items: TurnItem[]) => {
    const { transcript } = open(undefined, true);
    const run = { id: "r", ordinal: 1, status: "running" } as Run;
    transcript.read(snapshot([item("user_message" as TurnItem["type"], {}), ...items], [run]));
    expect(transcript.ready).toBe(true);
    return transcript.begun;
  };
  expect(begun()).toBe(false);
  expect(begun(item("command_execution", { id: "r:workspace-preparation" }))).toBe(false);
  expect(begun(item("error", { failure: { message: "It did not start." } }))).toBe(false);
  expect(begun(item("reasoning", { text: "Hm." }))).toBe(true);
});
