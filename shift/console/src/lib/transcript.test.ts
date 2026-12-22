import type { JobEventView } from "@lictory/shift-contracts/api";
import { expect, test } from "vitest";
import { createReader, layOut, plain, requestKey } from "./transcript.ts";

let seq = 0;
const event = (
  type: JobEventView["type"],
  data: Record<string, unknown>,
  generation = 1,
): JobEventView => ({ seq: ++seq, generation, type, data, at: new Date(seq * 1000).toISOString() });
const command = (itemId: string, status: string, output = "", generation = 1) =>
  event("command", { itemId, command: itemId, status, output }, generation);
const say = (itemId: string, text = itemId) => event("message", { itemId, text });

test("an item that is written again changes in place and keeps its first time", () => {
  const events = [command("test", "running"), say("a"), command("test", "completed", "ok")];
  const entries = createReader("")(events);
  expect(entries).toHaveLength(2);
  expect(entries[0]).toMatchObject({ status: "completed", output: "ok", at: events[0]!.at });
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
  const reply = (externalId: string, decision: string) =>
    event("request_answered", { externalId, generation: 1, decision, by: { name: "Priya" } });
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
test("a hidden step that failed is counted by its group", () => {
  const entries = createReader("")([command("a", "failed"), command("b", "completed")]);
  const [group] = layOut(entries, { live: false, toggled: new Set() });
  expect(group?.type === "group" && group.steps.filter((s) => s.status === "failed")).toHaveLength(
    1,
  );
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
