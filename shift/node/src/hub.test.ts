import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, onTestFinished, test, vi } from "vitest";
import { HubClient } from "./hub.ts";

async function hub(listener: RequestListener) {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const signal = new AbortController().signal;
const events = {
  events: [
    {
      seq: 1,
      type: "message" as const,
      at: new Date().toISOString(),
      data: { itemId: "m", text: "a" },
    },
  ],
};

test("a call is repeated until the hub answers, and what it refuses is not", async () => {
  let calls = 0;
  const url = await hub((req, res) => {
    calls++;
    if (calls === 1) return void req.socket.destroy();
    if (calls === 2) return void res.writeHead(502).end("<html>Bad gateway</html>");
    if (calls === 3) return void res.writeHead(200).end('{"acked":1}');
    res.writeHead(409).end('{"error":{"kind":"lease_lost","message":"Gone."}}');
  });
  const attempt = new HubClient(url, "credential").attempt("att1", "lease-token", signal);
  expect(await attempt.events(events)).toEqual({ acked: 1 });
  await expect(attempt.events(events)).rejects.toMatchObject({ kind: "lease_lost" });
  expect(calls).toBe(4);
});

test("unavailable optional evidence cannot stall a release", async () => {
  let calls = 0;
  const url = await hub((req, res) => {
    calls++;
    if (req.url!.endsWith("/release")) res.writeHead(200).end("{}");
    else res.writeHead(503).end();
  });
  const a = new HubClient(url, "credential").attempt("a", "lease", signal);
  await Promise.all(
    [
      a.diff({
        base: "a".repeat(40),
        head: "b".repeat(40),
        files: [],
        truncated: false,
        patch: null,
      }),
      a.keepSession({ inputSeq: 0 }, Buffer.alloc(1), signal),
    ].map((sent) => expect(sent).rejects.toMatchObject({ kind: "unavailable" })),
  );
  await a.release({ reason: "Stop", lastSeq: 0 });
  expect(calls).toBe(3);
});

test("a long conversation gets the time it takes to send, until the machine has to leave", async () => {
  const url = await hub(() => {});
  const a = new HubClient(url, "credential").attempt("a", "lease", signal);
  const limits = vi.spyOn(AbortSignal, "timeout");
  onTestFinished(() => limits.mockRestore());
  const leave = new AbortController();
  const sent = [1, 32 * 2 ** 20].map((bytes) =>
    a.keepSession({ inputSeq: 0 }, Buffer.alloc(bytes), leave.signal),
  );
  const ended = Promise.all(sent.map((s) => expect(s).rejects.toThrow("Leaving.")));
  const [short, long] = limits.mock.calls.map(([ms]) => ms) as [number, number];
  expect(short).toBeLessThan(31_000);
  // 2 Mbit/s, and never without an end.
  expect(long).toBeGreaterThan(130_000);
  expect(long).toBeLessThan(180_000);
  leave.abort(new Error("Leaving."));
  await ended;
});

test("a lost lease ends a call that waits", async () => {
  const url = await hub(() => {});
  const lost = new AbortController();
  const waiting = new HubClient(url, "c")
    .attempt("att1", "t", lost.signal)
    .inputs({ after: 0, wait: 25 });
  setTimeout(() => lost.abort(new Error("Lost.")), 50);
  await expect(waiting).rejects.toThrow("Lost.");
});

test("the credential does not follow a redirect", async () => {
  const seen: unknown[] = [];
  const elsewhere = await hub((req, res) => {
    seen.push(req.headers.authorization);
    res.end("{}");
  });
  const url = await hub((_, res) => void res.writeHead(307, { location: elsewhere }).end());
  await expect(
    new HubClient(url, "credential").claim({ freeSlots: 1, wait: 0 }, signal),
  ).rejects.toThrow();
  expect(seen).toEqual([]);
});
