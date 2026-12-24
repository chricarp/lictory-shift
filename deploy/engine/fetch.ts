// Gets the engine at the commit `source.json` names and builds it in `.engine`, which git ignores: `pnpm engine`.
// The commit decides, not the tag, so nobody can put other code in its place.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const engine = fileURLToPath(new URL("../../.engine", import.meta.url));
const built = `${engine}/apps/server/dist`;
const { repository, commit } = JSON.parse(
  readFileSync(new URL("source.json", import.meta.url), "utf8"),
) as { repository: string; commit: string };
const run = (command: string, ...args: string[]) =>
  execFileSync(command, args, { cwd: engine, stdio: "inherit" });
const head = () => {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: engine,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
};

if (!existsSync(`${engine}/.git`)) {
  mkdirSync(engine, { recursive: true });
  run("git", "init", "--quiet");
}
if (head() !== commit) {
  rmSync(built, { recursive: true, force: true });
  run("git", "fetch", "--quiet", "--depth", "1", repository, commit);
  run("git", "checkout", "--quiet", "--force", "--detach", commit);
}
if (existsSync(`${built}/bin.mjs`)) console.log("The engine is built already.");
else {
  const parts = ["t3...", "@t3tools/web...", "@t3tools/monorepo", "@t3tools/scripts..."];
  run("pnpm", "install", "--frozen-lockfile", ...parts.flatMap((part) => ["--filter", part]));
  run("node_modules/.bin/vp", "run", "--filter", "t3", "build");
}
