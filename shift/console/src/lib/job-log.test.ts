import type { JobEventView } from "@lictory/shift-contracts/api";
import { expect, test } from "vitest";
import { createJobLog } from "./job-log.ts";

const event = (seq: number): JobEventView => ({
  seq,
  generation: 1,
  type: "message",
  data: { itemId: `i${seq}`, text: `${seq}` },
  at: "2026-12-22T10:00:00.000Z",
});
/** A log on a hub that grows, answers when told to and can lose an answer. */
function server(length: number) {
  const s = {
    length,
    calls: 0,
    fail: 0,
    gate: null as Promise<void> | null,
    async read({ after, before, limit }: { after?: number; before?: number; limit: number }) {
      s.calls++;
      const all = Array.from({ length: s.length }, (_, i) => event(i + 1));
      await s.gate;
      if (s.fail > 0) {
        s.fail--;
        throw new Error("lost");
      }
      if (after !== undefined) return all.filter((e) => e.seq > after).slice(0, limit);
      return all.filter((e) => before === undefined || e.seq < before).slice(-limit);
    },
  };
  return s;
}
const seqs = (log: ReturnType<typeof createJobLog>) => log.state.get().events.map((e) => e.seq);
const upTo = (n: number, from = 1) => Array.from({ length: n - from + 1 }, (_, i) => i + from);

test("a long log starts at its end and grows both ways without gaps or repeats", async () => {
  const hub = server(1200);
  const log = createJobLog((range) => hub.read(range));
  await log.refresh();
  expect(seqs(log)).toEqual(upTo(1200, 901));
  hub.length = 2100;
  await log.refresh();
  await log.loadOlder();
  await log.loadOlder();
  expect(seqs(log)).toEqual(upTo(2100));
  expect(log.state.get().complete).toBe(true);
});

test("changes that arrive while the log is read are read too, in one more request", async () => {
  const hub = server(10);
  const log = createJobLog((range) => hub.read(range));
  let open = () => {};
  hub.gate = new Promise((resolve) => (open = resolve));
  const first = log.refresh();
  hub.length = 20;
  const others = [log.refresh(), log.refresh(), log.refresh()];
  open();
  await Promise.all([first, ...others]);
  expect(seqs(log)).toEqual(upTo(20));
  expect(hub.calls).toBe(2);
});

test("a lost answer keeps what was read, says so, and the next read closes the gap", async () => {
  const hub = server(5);
  const log = createJobLog((range) => hub.read(range));
  await log.refresh();
  hub.length = 8;
  hub.fail = 1;
  await log.refresh();
  expect(seqs(log)).toEqual(upTo(5));
  expect(log.state.get().error).toBeInstanceOf(Error);
  await log.refresh();
  expect(seqs(log)).toEqual(upTo(8));
  expect(log.state.get().error).toBeNull();
});

test("older pages are asked for once at a time and can be asked for again after a failure", async () => {
  const hub = server(700);
  const log = createJobLog((range) => hub.read(range));
  await log.refresh();
  hub.fail = 1;
  await log.loadOlder();
  expect(log.state.get()).toMatchObject({ loadingOlder: false, complete: false });
  await Promise.all([log.loadOlder(), log.loadOlder()]);
  expect(seqs(log)).toEqual(upTo(700));
});
