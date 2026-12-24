// Every upstream file we changed must be named in seams.json with its reason, and nothing else may
// differ from the upstream release we build on. What we change in copies while building or starting the
// engine is named there, too. Run with `--list` to see the differences.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { changes } from "../node/src/engine/upstream.ts";

type Seams = {
  upstream: { tag: string; commit: string };
  files: { path: string; why: string }[];
  built: { by: string; why: string; places: string[] }[];
};

const root = new URL("../../", import.meta.url).pathname;
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const { upstream, files, built }: Seams = JSON.parse(
  readFileSync(new URL("../seams.json", import.meta.url), "utf8"),
);

const ours = (path: string) =>
  path.startsWith("shift/") || /^\.github\/workflows\/shift-[^/]+$/.test(path);
const changed = git("diff", "--name-only", "--no-renames", upstream.commit)
  .split("\n")
  .filter((path) => path && !ours(path));
const declared = new Set(files.map((f) => f.path));

if (process.argv.includes("--list")) console.log(changed.join("\n") || "No upstream file differs.");
// A name that ends in a slash stands for all below it.
const covers = (name: string, path: string) =>
  name.endsWith("/") ? path.startsWith(name) : path === name;
const undeclared = changed.filter((path) => ![...declared].some((name) => covers(name, path)));
const stale = [...declared].filter((name) => !changed.some((path) => covers(name, path)));
for (const path of undeclared)
  console.error(
    `${path} differs from ${upstream.tag}. Undo it, or add it to shift/seams.json with the reason.`,
  );
for (const path of stale)
  console.error(`${path} no longer differs from ${upstream.tag}. Remove it from shift/seams.json.`);

const overlay = "deploy/engine/brand/build.mjs";
const places: Record<string, string[]> = {
  [overlay]: [
    ...readFileSync(new URL(`../${overlay}`, import.meta.url), "utf8").matchAll(
      /"(src\/[^"]+\.tsx?|index\.html|vite\.config\.ts)"/g,
    ),
  ].map((m) => `apps/web/${m[1]}`),
  "node/src/engine/upstream.ts": changes.map((c) => c.name),
};
const problems: string[] = [];
for (const [by, all] of Object.entries(places)) {
  const named = new Set(built.find((b) => b.by === by)?.places);
  for (const place of new Set(all)) {
    if (!named.delete(place))
      problems.push(`${by} changes "${place}". Name it in shift/seams.json.`);
    if (by === overlay && !existsSync(root + place))
      problems.push(`${place} is no longer in ${upstream.tag}. Update ${by}.`);
  }
  for (const place of named)
    problems.push(`${by} no longer changes "${place}". Remove it from shift/seams.json.`);
}
for (const problem of problems) console.error(problem);
if (undeclared.length || stale.length || problems.length) process.exit(1);
const inCopies = built.reduce((n, b) => n + b.places.length, 0);
console.log(
  `${files.length} declared seam${files.length === 1 ? "" : "s"} on ${upstream.tag}, ${inCopies} in copies of it.`,
);
