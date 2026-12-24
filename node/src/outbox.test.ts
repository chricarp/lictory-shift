import { eventLimits, type NodeEvent } from "@lictory/shift-contracts/events";
import { expect, test, vi } from "vitest";
import { HubError } from "./hub.ts";
import { Outbox } from "./outbox.ts";
import { redactor } from "./redact.ts";

/** A hub that keeps events as the real one does: gapless, and a repeat changes nothing. */
function hub() {
  const kept: NodeEvent[] = [];
  let trouble: ((acked: number) => void) | null = null;
  return {
    kept,
    next: (what: typeof trouble) => (trouble = what),
    async send({ events }: { events: NodeEvent[] }) {
      if (events[0]!.seq > kept.length + 1) throw new HubError("sequence_gap", "Gap.", kept.length);
      const size = Buffer.byteLength(JSON.stringify(events));
      if (
        events.length > eventLimits.batch ||
        (events.length > 1 && size > eventLimits.batchBytes + 1000)
      )
        throw new HubError("invalid", "Too large.");
      kept.push(...events.slice(kept.length + 1 - events[0]!.seq));
      const now = trouble;
      trouble = null;
      now?.(kept.length);
      return { acked: kept.length };
    },
  };
}
const open = (h: ReturnType<typeof hub>, onError = vi.fn<(e: unknown) => void>()) => ({
  outbox: new Outbox(h.send as never, redactor("a-secret-value"), onError, 1),
  onError,
});
const say = (outbox: Outbox, text: string) => outbox.add("message", { itemId: "m", text });

test("events arrive complete, in order and once", async () => {
  const h = hub();
  const { outbox } = open(h);
  for (let i = 1; i <= 450; i++) say(outbox, `${i} ${"x".repeat(5000)}`);
  await outbox.flush();
  say(outbox, "451");
  await outbox.flush();
  expect(h.kept.map((e) => e.seq)).toEqual(Array.from({ length: 451 }, (_, i) => i + 1));
  expect(outbox.lastSeq).toBe(451);
});

test("a hub that says it has less gets the rest again", async () => {
  const h = hub();
  const { outbox, onError } = open(h);
  h.next(() => {
    // It kept two of three, and says so on the next call.
    h.kept.pop();
    throw new HubError("sequence_gap", "Gap.", 2);
  });
  for (const text of ["a", "b", "c"]) say(outbox, text);
  await outbox.flush();
  expect(h.kept.map((e) => e.data.text)).toEqual(["a", "b", "c"]);
  expect(onError).not.toHaveBeenCalled();
});

test("nothing is sent after the hub took the attempt away", async () => {
  const h = hub();
  const { outbox, onError } = open(h);
  h.next(() => {
    throw new HubError("lease_lost", "Gone.");
  });
  say(outbox, "a");
  await expect(outbox.flush()).rejects.toThrow("Gone.");
  say(outbox, "b");
  await expect(outbox.flush()).rejects.toThrow("Gone.");
  expect(h.kept).toHaveLength(1);
  expect(onError).toHaveBeenCalledTimes(1);
});

test("an event the hub would refuse does not block the ones after it", async () => {
  const h = hub();
  const { outbox } = open(h);
  expect(outbox.add("command", { itemId: 5, status: "exploded" })).toBe(false);
  const question = { requestId: "q", kind: "question", title: "Which?" };
  expect(outbox.add("request", { ...question, detail: "x".repeat(100_000) })).toBe(false);
  expect(outbox.add("request", question)).toBe(true);
  say(outbox, "It is a-secret-value.");
  await outbox.flush();
  expect(h.kept.map((e) => e.type)).toEqual(["error", "error", "request", "message"]);
  expect(JSON.stringify(h.kept)).not.toContain("a-secret-value");
});

test("an agent that never stops talking ends its attempt before it fills the node's memory", async () => {
  const onError = vi.fn<(e: unknown) => void>();
  // A hub that is away.
  const outbox = new Outbox(() => new Promise(() => {}), redactor(), onError, 1);
  for (let i = 0; i < 6000; i++) say(outbox, "x".repeat(12_000));
  expect(onError).toHaveBeenCalledOnce();
  expect(outbox.lastSeq).toBeLessThan(3000);
});
