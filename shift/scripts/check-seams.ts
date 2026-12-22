// Every upstream file we changed must be named in seams.json with its reason, and nothing else may
// differ from the upstream release we build on. Run with `--list` to see the differences.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

type Seams = { upstream: { tag: string; commit: string }; files: { path: string; why: string }[] };

const root = new URL("../../", import.meta.url).pathname;
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const { upstream, files }: Seams = JSON.parse(
  readFileSync(new URL("../seams.json", import.meta.url), "utf8"),
);

const ours = (path: string) =>
  path.startsWith("shift/") ||
  path === ".github/README.md" ||
  /^\.github\/workflows\/shift-[^/]+$/.test(path);
const changed = git("diff", "--name-only", "--no-renames", upstream.commit)
  .split("\n")
  .filter((path) => path && !ours(path));
const declared = new Set(files.map((f) => f.path));

if (process.argv.includes("--list")) console.log(changed.join("\n") || "No upstream file differs.");
const undeclared = changed.filter((path) => !declared.has(path));
const stale = [...declared].filter((path) => !changed.includes(path));
for (const path of undeclared)
  console.error(
    `${path} differs from ${upstream.tag}. Undo it, or add it to shift/seams.json with the reason.`,
  );
for (const path of stale)
  console.error(`${path} no longer differs from ${upstream.tag}. Remove it from shift/seams.json.`);
if (undeclared.length || stale.length) process.exit(1);
console.log(`${files.length} declared seam${files.length === 1 ? "" : "s"} on ${upstream.tag}.`);
