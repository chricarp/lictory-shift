import { execFileSync } from "node:child_process";
import type { JobDetail } from "@lictory/shift-contracts/api";
import { UserError } from "./session.ts";

function git(...args: string[]) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function identity(raw: string) {
  const url = URL.parse(raw.replace(/^git@([^:]+):/, "ssh://git@$1/"));
  return url && url.host + url.pathname.replace(/(?:\.git)?\/?$/, "");
}
export function remote(push = false) {
  try {
    const urls = git("remote", "get-url", ...(push ? ["--push"] : []), "--all", "origin").split(
      "\n",
    );
    return urls.length === 1 ? identity(urls[0]!) : null;
  } catch {
    return null;
  }
}
export function matches(url: string, origin = remote()) {
  return !!origin && identity(url) === origin;
}
export function local(job: JobDetail, url: string, push: boolean) {
  const branch = job.change.branch;
  if (
    !branch ||
    !branch.startsWith("shift/") ||
    !matches(url) ||
    (push && !matches(url, remote(true)))
  )
    throw new UserError("Use a checkout whose origin matches the project and a Shift job branch.");
  if (push && !job.actions.includes("followUp"))
    throw new UserError("Wait for a completed job that accepts follow-ups.");
  if (job.attempts.at(-1)?.publication === "kept")
    throw new UserError("The branch is missing work. Publish again or download the patch first.");
  if (git("status", "--porcelain")) throw new UserError("Commit or put aside local edits first.");
  const ref = "refs/heads/" + branch;
  try {
    git("fetch", "--no-tags", "origin", ref);
    if (!push) {
      git("switch", "-c", branch, "FETCH_HEAD");
      return branch;
    }
    if (git("branch", "--show-current") !== branch)
      throw new UserError(`Switch to ${branch} before handing work back.`);
    git("merge-base", "--is-ancestor", "FETCH_HEAD", "HEAD");
    git("push", "origin", "HEAD:" + ref);
    return git("rev-parse", "HEAD");
  } catch (error) {
    if (error instanceof UserError) throw error;
    throw new UserError(
      push
        ? "Could not push. Check access and integrate the latest branch first."
        : `Could not check out ${branch}. Check access, publication and existing local branches.`,
    );
  }
}
