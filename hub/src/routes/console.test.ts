import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";
import { Hono } from "hono";
import { afterAll, describe, expect, it } from "vitest";
import { consoleRoutes } from "./console.ts";

const root = mkdtempSync(join(tmpdir(), "shift-console-"));
afterAll(() => rmSync(root, { recursive: true }));
const dist = join(root, "dist");
mkdirSync(join(dist, "assets"), { recursive: true });
writeFileSync(join(root, "secret.txt"), "outside");
writeFileSync(join(dist, "index.html"), "<title>console</title>");
writeFileSync(join(dist, "assets/main-abc.js"), "run()");
writeFileSync(join(dist, "assets/main-abc.js.br"), brotliCompressSync("run()"));

const appOf = (directory: string) =>
  new Hono()
    .get("/api/v1/me", (c) => c.json({ me: true }))
    .route("/", consoleRoutes(directory))
    .notFound((c) => c.json({ error: { kind: "not_found" } }, 404));
const app = appOf(dist);
const page = { headers: { accept: "text/html,*/*" } };

describe("the console's files", () => {
  it("answers every page address with the page, which is never kept without asking", async () => {
    for (const path of ["/", "/jobs/one", "/settings/account", "/index.html"]) {
      const response = await app.request(path, page);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("console");
      expect(response.headers.get("cache-control")).toBe("no-cache");
      expect(response.headers.get("content-security-policy")).toContain("script-src 'self'");
    }
  });
  it("answers an unchanged page with nothing", async () => {
    const etag = (await app.request("/", page)).headers.get("etag")!;
    const again = await app.request("/", {
      headers: { ...page.headers, "if-none-match": `W/${etag}` },
    });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");
  });
  it("keeps files named by content forever, and packs them for who can unpack", async () => {
    const plain = await app.request("/assets/main-abc.js");
    expect(plain.headers.get("cache-control")).toContain("immutable");
    expect(plain.headers.get("content-type")).toContain("text/javascript");
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(await plain.text()).toBe("run()");
    const packed = await app.request("/assets/main-abc.js", {
      headers: { "accept-encoding": "gzip, br" },
    });
    expect(packed.headers.get("content-encoding")).toBe("br");
    expect(packed.headers.get("vary")).toBe("Accept-Encoding");
    expect(brotliDecompressSync(await packed.arrayBuffer()).toString()).toBe("run()");
    const refused = await app.request("/assets/main-abc.js", {
      headers: { "accept-encoding": "br;q=0" },
    });
    expect(refused.headers.get("content-encoding")).toBeNull();
  });
  it("never answers a missing file or an unknown API address with the page", async () => {
    for (const path of [
      "/assets/gone-def.js",
      "/api/v1/nothing",
      "/api",
      "/node/v1/x",
      "/gateway/x",
      "/mcp",
    ])
      expect((await app.request(path, page)).status, path).toBe(404);
    expect((await app.request("/logo.png", { headers: { accept: "image/*" } })).status).toBe(404);
    expect((await app.request("/jobs/one", { method: "POST", ...page })).status).toBe(404);
    expect(await (await app.request("/api/v1/me", page)).json()).toEqual({ me: true });
  });
  it("serves nothing outside the build", async () => {
    for (const path of [
      "/../secret.txt",
      "/%2e%2e/secret.txt",
      "/assets/..%2f..%2fsecret.txt",
      "/assets/main-abc.js.br",
    ])
      expect(await (await app.request(path, page)).text()).not.toContain("outside");
  });
  it("says so when there is no build, and leaves the API alone", async () => {
    const bare = appOf(join(root, "none"));
    expect((await bare.request("/", page)).status).toBe(503);
    expect((await bare.request("/api/v1/me", page)).status).toBe(200);
  });
});
