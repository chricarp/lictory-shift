// Packs the node as machines get it: `node deploy/node/bundle.ts <folder> [engine image]`.
// The hub serves the folder. The same sources always give the same version.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const [out, image = "ghcr.io/chricarp/lictory-shift-engine:latest"] = process.argv.slice(2);
if (!out) throw new Error("Name a folder: node deploy/node/bundle.ts <folder> [engine image]");

type Package = { name: string; version: string; dependencies?: Record<string, string> };
const manifest = (folder: string): Package =>
  JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
const work = mkdtempSync(join(tmpdir(), "shift-bundle-"));
try {
  const copy = (from: string, to: string) =>
    cpSync(from, join(work, to), {
      recursive: true,
      dereference: true,
      filter: (path) =>
        !/\.(?:test\.ts|d\.[cm]?ts|map|md)$/.test(path) &&
        !(path !== from && /^(?:node_modules|test)$/.test(basename(path))),
    });
  const wanted: [name: string, from: string][] = [];
  for (const part of ["contracts", "node"]) {
    for (const path of ["package.json", "src"]) copy(join(root, part, path), `${part}/${path}`);
    for (const name of Object.keys(manifest(join(root, part)).dependencies ?? {}))
      if (!name.startsWith("@lictory/")) wanted.push([name, join(root, part)]);
  }
  // Flat, which is right as long as no two of them want different versions of a third.
  const taken = new Map<string, string>();
  for (const [name, from] of wanted) {
    const paths = createRequire(join(realpathSync(from), "package.json")).resolve.paths(name)!;
    const folder = realpathSync(
      paths
        .map((path) => join(path, name))
        .find((path) => globSync(join(path, "package.json"))[0])!,
    );
    const { version, dependencies } = manifest(folder);
    if (taken.has(name)) {
      if (taken.get(name) !== version) throw new Error(`Two versions of ${name}.`);
      continue;
    }
    taken.set(name, version);
    copy(folder, `node_modules/${name}`);
    for (const next of Object.keys(dependencies ?? {})) wanted.push([next, folder]);
  }
  mkdirSync(join(work, "node_modules/@lictory"), { recursive: true });
  // Node runs TypeScript only outside `node_modules`, so this one stays a link.
  symlinkSync("../../contracts", join(work, "node_modules/@lictory/shift-contracts"));
  cpSync(join(root, "LICENSE"), join(work, "LICENSE"));
  cpSync(join(dirname(fileURLToPath(import.meta.url)), "launch.sh"), join(work, "launch.sh"));

  const content = createHash("sha256").update(image);
  for (const file of globSync("**/*", { cwd: work, withFileTypes: true })
    .filter((f) => !f.isDirectory())
    .map((f) => join(f.parentPath, f.name))
    .toSorted()) {
    const link = globSync(file, { withFileTypes: true })[0]?.isSymbolicLink();
    content
      .update(`\0${file.slice(work.length)}\0`)
      .update(link ? readlinkSync(file) : readFileSync(file));
  }
  const version = `${manifest(join(root, "node")).version}-${content.digest("hex").slice(0, 12)}`;
  writeFileSync(join(work, "release.json"), JSON.stringify({ version, image }));
  const packed = execFileSync(
    "tar",
    [
      "--sort=name",
      "--mtime=@0",
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      "--mode=go-w,a+rX",
      "-cf",
      "-",
      ".",
    ],
    { cwd: work, maxBuffer: 2 ** 28 },
  );
  const bundle = execFileSync("gzip", ["-n", "-9"], { input: packed, maxBuffer: 2 ** 28 });
  mkdirSync(out, { recursive: true });
  const sha256 = createHash("sha256").update(bundle).digest("hex");
  writeFileSync(join(out, "node.tar.gz"), bundle);
  cpSync(join(dirname(fileURLToPath(import.meta.url)), "install.sh"), join(out, "install.sh"));
  writeFileSync(join(out, "release.json"), JSON.stringify({ version, image, sha256 }));
  console.log(`${version}, ${(bundle.length / 1e6).toFixed(1)} MB`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
