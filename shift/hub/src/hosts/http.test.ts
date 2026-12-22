import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, expect, test } from "vitest";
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
