import type { JobEventView } from "@lictory/shift-contracts/api";
import { expect, test } from "vitest";
import { createReader, layOut, plain, requestKey } from "./transcript.ts";
import { workedMs } from "./worked.ts";

let seq = 0;
const event = (
  type: JobEventView["type"],
  data: Record<string, unknown>,
  generation = 1,
): JobEventView => ({ seq: ++seq, generation, type, data, at: new Date(seq * 1000).toISOString() });
const command = (itemId: string, status: string, output = "", generation = 1) =>
  event("command", { itemId, command: itemId, status, output }, generation);
const say = (itemId: string, text = itemId) => event("message", { itemId, text });

test("a diagnostic repeated as an agent message stays in details", () => {
  const detail = "API Error: 502";
  expect(
    createReader("")([say("last", detail), event("error", { message: "Provider down.", detail })]),
  ).toMatchObject([{ kind: "error", detail }]);
});

test("the name an agent gave its change is the job's, not a line of what it says", () => {
  const events = [say("a", "Title: Round every line"), say("b", "Title: Round it\n\nDone.")];
  expect(createReader("")(events)).toMatchObject([{ kind: "agent", text: "Done." }]);
});

test("a decision stands on the command it was about, whichever came first", () => {
  const ask = (requestId: string, title: string) =>
    event("request", { requestId, kind: "permission", title, options: [] });
  const reply = (requestId: string, decision: string, text?: string) =>
    event("request_answered", { requestId, generation: 1, decision, text, by: { name: "Priya" } });
  const events = [
    ask("1", "npm test"),
    reply("1", "approve"),
    event("command", { itemId: "a", command: "npm test", status: "completed" }),
    event("command", { itemId: "b", command: "npm run lint", status: "failed" }),
    ask("2", "npm run lint"),
    reply("2", "deny"),
    ask("3", "Edit a.ts"),
    reply("3", "approve"),
    event("command", { itemId: "c", command: "ls", status: "completed" }),
    ask("4", "ls"),
    reply("4", "deny", "Not here."),
  ];
  const reader = createReader("");
  const entries = reader(events);
  expect(entries.map((e) => [e.kind, "allowed" in e ? e.allowed?.yes : undefined])).toEqual([
    ["command", true],
    ["command", false],
    // Nothing else says these.
    ["request", undefined],
    ["command", undefined],
    ["request", undefined],
  ]);
  expect(reader([...events, say("x")])[0]).toBe(entries[0]);
});
test("an edit that did not work is a failed step with its reason", () => {
  const failed = "String to replace not found in file.";
  const files = [{ path: "a.ts", kind: "modify" }];
  expect(createReader("")([event("file_change", { files, failed })])).toMatchObject([
    { kind: "files", status: "failed", title: "a.ts", output: failed },
  ]);
});
test("time between attempts is not counted as work", () => {
  const at = (minute: number) => new Date(minute * 60_000).toISOString();
  const attempts = [
    { startedAt: at(0), endedAt: at(2) },
    { startedAt: at(60), endedAt: null },
    { startedAt: null, endedAt: null },
  ];
  expect(workedMs(attempts, 63 * 60_000)).toBe(5 * 60_000);
});

test("an item that is written again changes in place and keeps its first time", () => {
  const events = [command("test", "running"), say("a"), command("test", "completed", "ok")];
  const entries = createReader("")(events);
  expect(entries).toHaveLength(2);
  expect(entries[0]).toMatchObject({ status: "completed", output: "ok", at: events[0]!.at });
});
test("files handed over together stand together", () => {
  const file = (id: string) => event("file", { id, name: `${id}.png`, size: 1 });
  const events = [say("a"), file("one"), file("two"), say("b"), file("three")];
  const kinds = createReader("")(events).map((e) => (e.kind === "handed" ? e.files.length : 0));
  expect(kinds).toEqual([0, 2, 0, 1]);
});
test("another attempt that reuses an item's name is another entry", () => {
  const entries = createReader("")([command("1", "failed"), command("1", "running", "", 2)]);
  expect(entries.map((e) => "status" in e && e.status)).toEqual(["failed", "running"]);
});
test("a step nobody finished is over with its attempt or its job", () => {
  const after = (end: JobEventView) =>
    createReader("")([command("1", "running"), end]).map((e) => "status" in e && e.status)[0];
  expect(after(event("lost", { node: "a" }))).toBe("failed");
  expect(after(event("assigned", { node: "b" }, 2))).toBe("failed");
  expect(after(event("state", { step: "cancel", to: "canceled" }))).toBe("failed");
  expect(after(event("state", { step: "finish", to: "completed" }))).toBe("completed");
  expect(after(event("state", { step: "wait", to: "waiting" }))).toBe("running");
});
test("what did not change is the same object, so its row does not render again", () => {
  const reader = createReader("");
  const events = [say("a"), command("x", "running")];
  const before = reader(events);
  const after = reader([...events, command("x", "completed")]);
  expect(after[0]).toBe(before[0]);
  expect(after[1]).not.toBe(before[1]);
});
test("answers go to the requests they answer, whatever their titles", () => {
  const ask = (requestId: string) => event("request", { requestId, title: "Run a command" });
  const reply = (requestId: string, decision: string) =>
    event("request_answered", { requestId, generation: 1, decision, by: { name: "Priya" } });
  const entries = createReader("")([
    ask("1"),
    ask("2"),
    reply("2", "deny"),
    reply("1", "approve"),
    ask("3"),
  ]);
  expect(entries.map((e) => e.kind === "request" && [e.requestKey, e.answer?.decision])).toEqual([
    [requestKey(1, "1"), "approve"],
    [requestKey(1, "2"), "deny"],
    [requestKey(1, "3"), undefined],
  ]);
});
test("events nobody knows yet and broken data do not break the page", () => {
  const strange = event("message", { itemId: 5, text: { no: "text" } });
  const unknown = { ...event("message", {}), type: "from_a_newer_hub" } as never;
  expect(
    createReader("")([strange, unknown, event("file_change", { files: "x" }), say("a")]),
  ).toHaveLength(1);
});
test("terminal colors and links are taken out, the words stay", () => {
  expect(plain("\u001B[31mred\u001B[0m \u001B]8;;https://x.test\u0007link\u001B]8;;\u0007")).toBe(
    "red link",
  );
});

test("finished steps fold, the running ones show their end, and a toggle opens all", () => {
  const steps = Array.from({ length: 8 }, (_, i) => command(`s${i}`, "completed"));
  const more = Array.from({ length: 7 }, (_, i) => command(`t${i}`, "completed"));
  const entries = createReader("")([...steps, say("a"), ...more]);
  const kinds = (rows: ReturnType<typeof layOut>) => rows.map((r) => r.type);
  const live = layOut(entries, { live: true, toggled: new Set() });
  expect(kinds(live)).toEqual(["group", "entry", "group", ...Array(5).fill("step")]);
  const ended = layOut(entries, { live: false, toggled: new Set() });
  expect(kinds(ended)).toEqual(["group", "entry", "group"]);
  const opened = layOut(entries, { live: false, toggled: new Set([ended[0]!.key]) });
  expect(opened).toHaveLength(3 + 8);
  expect(new Set(opened.map((r) => r.key)).size).toBe(opened.length);
});
test("a folded group still shows what failed in it", () => {
  const entries = createReader("")([command("a", "failed"), command("b", "completed")]);
  const rows = layOut(entries, { live: false, toggled: new Set() });
  expect(rows.map((r) => (r.type === "step" ? r.step.title : r.type))).toEqual(["group", "a"]);
});
test("each helper has one group under its name, however its steps are mixed with others", () => {
  const helper = { agent: { id: "h", name: "Tester" } };
  const by = (n: number) =>
    event("command", { itemId: `h${n}`, command: "x", status: "completed", ...helper });
  const entries = createReader("")([
    command("a", "completed"),
    by(1),
    command("b", "completed"),
    by(2),
    event("message", { itemId: "m", text: "All green.", ...helper }),
    say("Done."),
  ]);
  const rows = layOut(entries, { live: false, toggled: new Set() });
  expect(rows.map((r) => (r.type === "group" ? [r.from, r.steps.length] : r.type))).toEqual([
    [undefined, 2],
    ["Tester", 3],
    "entry",
  ]);
});
test("an answered request keeps the whole action, the decision, the words and the person", () => {
  const long = "rm -rf ./dist &&\ngit push --force origin main";
  const [entry] = createReader("")([
    event("request", {
      requestId: "1",
      kind: "permission",
      title: "rm -rf ./dist &&",
      detail: "The build is stale.",
      action: { kind: "command", request: long },
    }),
    event("request_answered", {
      requestId: "1",
      generation: 1,
      decision: "deny",
      text: "Never force.",
      by: { name: "Priya" },
    }),
  ]);
  expect(entry).toMatchObject({
    code: long,
    detail: "The build is stale.",
    answer: { by: "Priya", decision: "deny", words: "Never force." },
  });
  const [question] = createReader("")([
    event("request", {
      requestId: "2",
      kind: "question",
      title: "?",
      options: [
        { id: "0", label: "90 days" },
        { id: "1", label: "A year" },
        { id: "2", label: "Never" },
      ],
    }),
    event("request_answered", {
      requestId: "2",
      generation: 1,
      decision: "answer",
      optionIds: ["0", "1"],
    }),
  ]);
  expect(question).toMatchObject({ answer: { words: "90 days, A year" } });
});
test("one line says where the last visit ended, and none when nothing is new", () => {
  const events = [say("a"), say("b"), say("c")];
  const entries = createReader("")(events);
  const kinds = (seen: number) =>
    layOut(entries, { live: false, toggled: new Set(), seen }).map((r) => r.type);
  expect(kinds(events[0]!.seq)).toEqual(["entry", "seen", "entry", "entry"]);
  expect(kinds(events[2]!.seq)).toEqual(["entry", "entry", "entry"]);
  expect(kinds(0)).toEqual(["entry", "entry", "entry"]);
});

const deed = (itemId: string, name: string, input: object, state = "completed", who = "Priya") =>
  event("tool", { itemId, name, input, status: state, by: { id: who, name: who } });
test("what a person did in the workspace names them and stands apart from the agent's steps", () => {
  const entries = createReader("")([
    deed("w1", "projects.writeFile", { path: "src/a.ts" }, "running"),
    deed("w1", "projects.writeFile", { path: "src/a.ts" }, "failed"),
    event("tool", { itemId: "t", name: "projects.writeFile", status: "completed" }),
    deed("w2", "something.new", {}),
  ]);
  expect(entries).toHaveLength(3);
  expect(entries[0]).toMatchObject({ kind: "deed", by: "Priya", about: "src/a.ts", failed: true });
  expect(entries[1]).toMatchObject({ kind: "tool" });
  expect(entries[2]).toMatchObject({ kind: "deed", did: expect.stringContaining("something.new") });
});
test("one person saving one file again and again is one line, and a failure never hides in it", () => {
  const save = (n: number, state?: string, who?: string) =>
    deed(`s${n}`, "projects.writeFile", { path: "src/a.ts" }, state, who);
  const rows = layOut(
    createReader("")([save(1), save(2), save(3, "failed"), save(4), save(5, undefined, "Mateo")]),
    { live: false, toggled: new Set() },
  );
  expect(rows).toHaveLength(4);
});

test("a message the agent never got says so, until someone sent it again", () => {
  const said = (seq: number, input: number) =>
    ({
      ...event("person_message", { text: "Keep it eager", input, by: { name: "Olivia" } }),
      seq,
    }) as JobEventView;
  const lost = event("undelivered", { input: 1, message: "Its session restarted." });
  const read = createReader("Task");
  expect(read([said(1, 1), lost])).toMatchObject([
    { kind: "person", lost: { why: "Its session restarted.", again: false } },
  ]);
  const all = read([said(1, 1), lost, said(3, 2)]);
  expect(all[0]).toMatchObject({ lost: { again: true } });
  expect(all[1]).not.toHaveProperty("lost");
});
