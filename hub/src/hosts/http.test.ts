import dns from "node:dns";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { afterAll, expect, onTestFinished, test, vi } from "vitest";
import { z } from "zod";
import { client } from "./http.ts";

let version = 1;
const seen: (string | undefined)[] = [];
const server = createServer((req, res) => {
  seen.push(req.headers["if-none-match"]);
  const etag = `"${version}-${req.headers.authorization}"`;
  res.setHeader("ETag", etag);
  if (req.headers["if-none-match"] === etag) return res.writeHead(304).end();
  res.end(JSON.stringify({ version, for: req.headers.authorization }));
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
afterAll(() => void server.close());
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const answer = z.object({ version: z.number(), for: z.string() });

test("an unchanged answer is not sent twice, a changed one is, and credentials never share one", async () => {
  const anna = client(base, { Authorization: "anna" });
  expect(await anna.api("/a", answer)).toEqual({ version: 1, for: "anna" });
  expect(await anna.api("/a", answer)).toEqual({ version: 1, for: "anna" });
  version = 2;
  expect(await anna.api("/a", answer)).toEqual({ version: 2, for: "anna" });
  expect(await client(base, { Authorization: "ben" }).api("/a", answer)).toMatchObject({
    for: "ben",
  });
  expect(seen).toEqual([undefined, '"1-anna"', '"1-anna"', undefined]);
});

test("a name with several addresses is tried until one answers", async () => {
  // Often IPv6 comes first, and nothing listens there: on this machine, or behind a tunnel.
  const real = dns.lookup;
  vi.spyOn(dns, "lookup").mockImplementation(((name: string, options: object, done: any) =>
    name === "localhost"
      ? done(null, [
          { address: "::1", family: 6 },
          { address: "127.0.0.1", family: 4 },
        ])
      : real(name, options, done)) as typeof dns.lookup);
  onTestFinished(() => void vi.restoreAllMocks());
  const named = client(base.replace("127.0.0.1", "localhost"), { Authorization: "eve" });
  expect(await named.api("/b", answer)).toMatchObject({ for: "eve" });
});

test("a certificate nobody vouches for is named, with what to do", async () => {
  const pem = execFileSync(
    "openssl",
    "req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj /CN=localhost -keyout - -out -".split(
      " ",
    ),
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  const own = https.createServer({ key: pem, cert: pem }, (_, res) => res.end("{}"));
  await new Promise<void>((resolve) => own.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void own.close());
  const at = `https://127.0.0.1:${(own.address() as AddressInfo).port}`;
  await expect(client(at, {}).api("/c", answer)).rejects.toThrow("Add it to the hub's ca.pem.");
});
