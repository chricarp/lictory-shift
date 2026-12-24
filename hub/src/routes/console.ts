import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { router } from "./kit.ts";

const types: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
};
const encodings = [
  ["br", ".br"],
  ["gzip", ".gz"],
] as const;

type Asset = {
  body: Uint8Array<ArrayBuffer>;
  type: string;
  etag: string;
  packed: Partial<Record<"br" | "gzip", Uint8Array<ArrayBuffer>>>;
};

/** Every file of the build, by address. Requests look names up here and never touch the disk. */
function readBuild(directory: string) {
  const assets = new Map<string, Asset>();
  if (!existsSync(join(directory, "index.html"))) return assets;
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    const type = types[extname(entry.name)];
    if (!entry.isFile() || !type) continue;
    const path = join(entry.parentPath, entry.name);
    const body = readFileSync(path);
    const packed: Asset["packed"] = {};
    for (const [name, suffix] of encodings)
      if (existsSync(path + suffix)) packed[name] = readFileSync(path + suffix);
    assets.set(`/${relative(directory, path).split(sep).join("/")}`, {
      body,
      type,
      packed,
      etag: `"${createHash("sha256").update(body).digest("base64url").slice(0, 22)}"`,
    });
  }
  return assets;
}

/** Addresses of machines. An unknown one is an error there, never a page. */
const machine = /^\/(?:api|assets|gateway|healthz|mcp|node|readyz)(?:\/|$)/;

const policy = [
  "default-src 'none'",
  "script-src 'self'",
  // Menus and lists place themselves with style attributes; no style element is ever inline.
  "style-src 'self'",
  "style-src-attr 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  // GitHub takes the description of a new app as a form post, on whatever host it runs.
  "form-action 'self' https:",
  "frame-ancestors 'none'",
].join("; ");

const built = fileURLToPath(new URL("../../../console/dist", import.meta.url));

/** The console: one page for every address nothing else answers, and the files it loads. */
export function consoleRoutes(directory = built) {
  const assets = readBuild(directory);
  return router().get("*", async (c, next) => {
    const page = c.req.header("accept")?.includes("text/html") ?? false;
    const known = c.req.path === "/index.html" ? undefined : assets.get(c.req.path);
    if (!known && (machine.test(c.req.path) || !page)) return next();
    const asset = known ?? assets.get("/index.html");
    if (!asset)
      return c.text(
        "The console is not built. Run `pnpm --filter @lictory/shift-console build`.",
        503,
      );
    // Vite names files in /assets by their content. Everything else is asked for again every time.
    c.header(
      "Cache-Control",
      known && c.req.path.startsWith("/assets/")
        ? "public, max-age=31536000, immutable"
        : "no-cache",
    );
    c.header("ETag", asset.etag);
    if (!known) c.header("Content-Security-Policy", policy);
    if (Object.keys(asset.packed).length) c.header("Vary", "Accept-Encoding");
    if (
      c.req
        .header("if-none-match")
        ?.split(/,\s*/)
        .some((tag) => tag.replace(/^W\//, "") === asset.etag)
    )
      return c.body(null, 304);
    c.header("Content-Type", asset.type);
    const accepted = (c.req.header("accept-encoding") ?? "")
      .split(",")
      .filter((part) => !/;\s*q=0(?:\.0*)?\s*$/.test(part))
      .map((part) => part.split(";")[0]!.trim());
    for (const [name] of encodings) {
      const body = asset.packed[name];
      if (!body || !accepted.includes(name)) continue;
      c.header("Content-Encoding", name);
      return c.body(body);
    }
    return c.body(asset.body);
  });
}
