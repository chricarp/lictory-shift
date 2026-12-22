// Brings in a newer upstream release: `node scripts/sync-upstream.ts [tag]`. Merges on a branch of its own,
// names the seams in conflict and records the new base. A person reviews and merges the branch.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const root = new URL("../../", import.meta.url).pathname;
const file = new URL("../seams.json", import.meta.url);
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

const seams = JSON.parse(readFileSync(file, "utf8"));
if (git("status", "--porcelain")) throw new Error("Commit your work first.");
git("fetch", "--tags", "upstream");
const stable = /^v\d+\.\d+\.\d+$/;
const newest = git("tag", "--sort=-v:refname")
  .split("\n")
  .find((tag) => stable.test(tag));
const tag = process.argv[2] ?? newest;
if (!tag || tag === seams.upstream.tag) {
  console.log(`Already on ${seams.upstream.tag}.`);
  process.exit(0);
}
const commit = git("rev-parse", `${tag}^{commit}`);
git("switch", "-c", `sync/${tag}`);
const merge = spawnSync("git", ["merge", "--no-commit", "--no-ff", commit], {
  cwd: root,
  stdio: "inherit",
});
const conflicts = git("diff", "--name-only", "--diff-filter=U").split("\n").filter(Boolean);
writeFileSync(
  file,
  `${JSON.stringify({ ...seams, upstream: { ...seams.upstream, tag, commit } }, null, 2)}\n`,
);
git("add", "shift/seams.json");
if (merge.status !== 0 && !conflicts.length)
  throw new Error("The merge failed. See git's message above.");
console.log(
  conflicts.length
    ? `Resolve, then commit:\n${conflicts.map((path) => `  ${path}`).join("\n")}`
    : `${tag} merged without conflicts. Install, build the engine, run \`pnpm seams\` and the e2e tests, then commit.`,
);
