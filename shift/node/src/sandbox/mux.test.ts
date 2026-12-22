import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { PassThrough, type Duplex } from "node:stream";
import { buffer } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import { Mux } from "./mux.ts";

function pair() {
  const [there, back] = [new PassThrough(), new PassThrough()];
  const a = new Mux(back, there, "supervisor");
  const b = new Mux(there, back, "sandbox");
  return { a, b, there, back };
}
const frame = (type: number, id: number, data = Buffer.alloc(0)) => {
  const head = Buffer.alloc(9);
  head.writeUInt32BE(data.length);
  head[4] = type;
  head.writeUInt32BE(id, 5);
  return Buffer.concat([head, data]);
};

test("many streams at once arrive whole, each on its own, with either side ending first", async () => {
  const { a, b } = pair();
  b.onStream = (_, stream) => void stream.pipe(stream);
  await Promise.all(
    Array.from({ length: 40 }, async (_, i) => {
      const sent = randomBytes(i % 5 === 0 ? 3_000_000 : i * 1000);
      const stream = a.open("echo");
      stream.end(sent);
      expect(sent.equals(await buffer(stream))).toBe(true);
    }),
  );
});

test("a reader that stops holds up its own stream only", async () => {
  const { a, b } = pair();
  const got: Record<string, Duplex> = {};
  b.onStream = (to, stream) => (got[to] = stream);
  const stuck = a.open("stuck");
  let sent = 0;
  const push = () =>
    stuck.write(randomBytes(100_000), (error) => !error && ((sent += 100_000), push()));
  push();
  await sleep(50);
  const held = sent;
  await sleep(50);
  expect(sent).toBe(held);
  expect(held).toBeLessThan(3_000_000);
  const other = a.open("other");
  other.end("still here");
  await sleep(10);
  expect(String(await buffer(got.other!))).toBe("still here");
});

test("what was sent before the end is read although the sender is gone", async () => {
  const { a, b } = pair();
  const opened = Promise.withResolvers<Duplex>();
  b.onStream = (_, stream) => opened.resolve(stream);
  const stream = a.open("x");
  stream.resume().end(randomBytes(200_000));
  const there = await opened.promise;
  there.end();
  await once(stream, "close");
  expect((await buffer(there)).length).toBe(200_000);
});

test("a peer that ignores the window loses the stream, one that breaks the frames loses everything", async () => {
  const { a, b, back } = pair();
  b.onStream = () => {};
  const stream = a.open("x");
  const failed = once(stream, "error");
  for (let i = 0; i < 40; i++) back.write(frame(2, 3, Buffer.alloc(64 * 1024 + 1)));
  await failed;
  const broken = new Promise<void>((resolve) => (a.onBroken = resolve));
  back.write(frame(0, 0, Buffer.from("not json")));
  await broken;
  const long = new Promise<void>((resolve) => (a.onBroken = resolve));
  back.write(Buffer.alloc(9, 0xff));
  await long;
});

test("the sandbox cannot open more streams than there may be, nor take the supervisor's numbers", async () => {
  const { a, back, there } = pair();
  let opened = 0;
  a.onStream = () => opened++;
  there.resume();
  for (let i = 0; i < 1100; i++) back.write(frame(1, i * 2 + 2, Buffer.from("proxy")));
  back.write(frame(1, 5001, Buffer.from("proxy")));
  await sleep(20);
  expect(opened).toBe(1024);
});

test("a lost line ends every stream", async () => {
  const { a, there } = pair();
  const streams = [a.open("x"), a.open("y")];
  const closed = Promise.all(streams.map((s) => once(s, "close")));
  there.destroy();
  await closed;
});

test("a sandbox that asks and never listens is cut off, and slow bytes cost no more than fast ones", async () => {
  const there = new PassThrough({ highWaterMark: 1 });
  const back = new PassThrough();
  const a = new Mux(back, there, "supervisor");
  let broken = false;
  a.onBroken = () => (broken = true);
  // Refused, and each refusal is an answer.
  const refused = Buffer.concat(Array.from({ length: 5000 }, () => frame(1, 5001)));
  for (let i = 0; i < 30 && !broken; i++) {
    back.write(refused);
    await sleep(1);
  }
  expect(broken).toBe(true);

  const slow = new PassThrough();
  const b = new Mux(slow, new PassThrough().resume(), "supervisor");
  const got = Promise.withResolvers<object>();
  b.onControl = got.resolve;
  const whole = frame(0, 0, Buffer.from(JSON.stringify({ x: "y".repeat(2_000_000) })));
  const started = performance.now();
  for (let i = 0; i < whole.length; i += 200) slow.write(whole.subarray(i, i + 200));
  await got.promise;
  expect(performance.now() - started).toBeLessThan(3000);
});
