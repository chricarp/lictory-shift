// The small repository a trial starts with, its default branch broken, on this machine only: node sample.ts <folder> <port>
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { buffer, text } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { sample } from "@lictory/shift-contracts/sample";
import { must, run } from "./proc.ts";

const files: Record<string, string> = {
  "README.md": `# Greet

Says hello on the command line.

\`\`\`sh
node greet.js Ada    # Hello, Ada!
npm test
\`\`\`
`,
  "package.json": `{
  "name": "greet",
  "type": "module",
  "scripts": { "test": "node --test" }
}
`,
  "greet.js": `import { pathToFileURL } from "node:url";

export const greet = (name = "world") => \`Hello, \${name}!\`;

if (import.meta.url === pathToFileURL(process.argv[1]).href) console.log(greet(process.argv[2]));
`,
  "test/greet.test.js": `import assert from "node:assert/strict";
import { test } from "node:test";
import { greet } from "../greet.js";

test("greets by name", () => {
  assert.equal(greet("Ada"), "Hello, Ada!");
});
test("greets everyone without one", () => {
  assert.equal(greet(), "Hello, world!");
});
`,
};

/** The last commit moved the default name to where the tests do not see it. */
const broken = files["greet.js"]!.replace('name = "world"', "name").replace(
  "greet(process.argv[2])",
  'greet(process.argv[2] ?? "world")',
);

const envOf = (root: string) => ({
  PATH: process.env.PATH!,
  HOME: root,
  GIT_AUTHOR_NAME: "Lictory Shift",
  GIT_AUTHOR_EMAIL: "sample@localhost",
  GIT_COMMITTER_NAME: "Lictory Shift",
  GIT_COMMITTER_EMAIL: "sample@localhost",
});
const bareOf = (root: string) => join(root, `${sample.fullName}.git`);

/** Makes the repository once. What jobs pushed since stays. */
async function make(root: string): Promise<void> {
  const bare = bareOf(root);
  if (existsSync(bare)) return;
  const work = join(root, "start");
  const git = (...args: string[]) => must(["git", ...args], { cwd: work, env: envOf(root) });
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(work, name)), { recursive: true });
    writeFileSync(join(work, name), content);
  }
  await git("init", "--quiet", "--initial-branch=main");
  await git("add", "--all");
  await git("commit", "--quiet", "--message=Say hello");
  writeFileSync(join(work, "greet.js"), broken);
  await git("commit", "--quiet", "--all", "--message=Choose the name on the command line");
  // Whole or not at all, should this be stopped here.
  await git("clone", "--quiet", "--bare", ".", `${bare}.new`);
  await git("--git-dir", `${bare}.new`, "config", "http.receivepack", "true");
  renameSync(`${bare}.new`, bare);
}

type Result = { passed: boolean; output: string };
/** Runs the tests of one commit. Null: they could not run. */
export type Check = (bare: string, sha: string) => Promise<Result | null>;
/** An agent wrote that code, so it gets a container with no network and nothing of this machine. */
const inContainer =
  (image: string): Check =>
  async (bare, sha) => {
    const script = `git --git-dir "$1" archive "$2" | docker run --rm --interactive --network none --read-only \
--tmpfs /tmp --workdir /tmp --env HOME=/tmp --cap-drop ALL --security-opt no-new-privileges --memory 512m \
--pids-limit 128 --entrypoint sh "$3" -c 'mkdir w && cd w && tar -x && timeout 60 npm test' 2>&1`;
    const { code, stdout } = await run(["sh", "-c", script, "sh", bare, sha, image], {
      env: { PATH: process.env.PATH! },
      timeoutMs: 90_000,
      keepBytes: 4000,
    });
    // Docker's own failures say nothing about the commit.
    return code < 0 || (code >= 125 && code <= 127) ? null : { passed: code === 0, output: stdout };
  };

type Merge = {
  iid: number;
  source_branch: string;
  target_branch: string;
  title: string;
  /** Null while it is open. */
  merged: { head: string; commit: string } | null;
};
type State = { merges: Merge[]; runs: (Result & { id: number; sha: string; at: string })[] };
class Refused extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

/** As much of GitLab's API as Shift needs, so a change here is checked, approved and merged like any other. */
function gitlab(root: string, check: Check | null) {
  const bare = bareOf(root);
  const file = join(root, "state.json");
  const state: State = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : { merges: [], runs: [] };
  const save = () => {
    writeFileSync(`${file}.new`, JSON.stringify(state));
    renameSync(`${file}.new`, file);
  };
  const git = (...args: string[]) =>
    must(["git", "--git-dir", bare, ...args], { env: envOf(root) }).then((s) => s.trim());
  const head = (branch: string) =>
    git("rev-parse", "--verify", "--quiet", "--end-of-options", `refs/heads/${branch}`).catch(
      () => {
        throw new Refused(404);
      },
    );

  const running = new Map<string, Promise<unknown>>();
  /** The result for a commit, which whoever asks first waits for. */
  async function checked(sha: string) {
    const known = () => state.runs.find((r) => r.sha === sha);
    if (!check || known()) return known();
    if (!running.has(sha)) {
      const at = new Date().toISOString();
      const done = check(bare, sha)
        .then((result) => {
          if (!result) return;
          state.runs.push({ ...result, id: state.runs.length + 1, sha, at });
          save();
        })
        .finally(() => running.delete(sha));
      running.set(sha, done);
    }
    await running.get(sha);
    return known();
  }

  async function view(m: Merge, origin: string) {
    const target = await head(m.target_branch);
    const sha = m.merged?.head ?? (await head(m.source_branch));
    const names = m.merged ? "" : await git("diff", "--name-only", `${target}...${sha}`);
    const tree = m.merged ? null : await merged(target, sha);
    return {
      iid: m.iid,
      source_project_id: 1,
      target_project_id: 1,
      source_branch: m.source_branch,
      target_branch: m.target_branch,
      state: m.merged ? "merged" : "opened",
      sha,
      web_url: `${origin}/${sample.fullName}/-/merge_requests/${m.iid}`,
      draft: false,
      merge_commit_sha: m.merged?.commit ?? null,
      squash_commit_sha: null,
      has_conflicts: !m.merged && !tree,
      diff_refs: { start_sha: target },
      changes_count: String(names ? names.split("\n").length : 0),
    };
  }
  /** The files after a merge. Null: they conflict. */
  const merged = (target: string, sha: string) =>
    git("merge-tree", "--write-tree", "--no-messages", target, sha).catch(() => null);

  return async (
    method: string,
    path: string[],
    query: URLSearchParams,
    body: unknown,
    origin: string,
  ) => {
    const [project, what, ...rest] = path;
    if (project === undefined)
      return [
        {
          path_with_namespace: sample.fullName,
          http_url_to_repo: `${origin}/${sample.fullName}.git`,
          default_branch: "main",
        },
      ];
    if (project !== sample.fullName) throw new Refused(404);
    if (what === "statuses" && method === "POST") return {};
    if (what === "repository" && rest[0] === "branches")
      return { commit: { id: await head(rest[1]!) } };
    if (what === "repository" && rest[0] === "commits" && rest[2] === "statuses") {
      const result = await checked(rest[1]!);
      return result
        ? [
            {
              name: "npm test",
              sha: result.sha,
              status: result.passed ? "success" : "failed",
              description: result.passed ? null : result.output,
            },
          ]
        : [];
    }
    if (what === "pipelines" && !rest.length) {
      const ref = query.get("ref") ?? "main";
      await checked(await head(ref));
      const commits = (await git("rev-list", "--first-parent", `refs/heads/${ref}`)).split("\n");
      return state.runs
        .filter((r) => commits.includes(r.sha))
        .toReversed()
        .map((r) => ({
          id: r.id,
          ref,
          sha: r.sha,
          web_url: `${origin}/${sample.fullName}/-/pipelines/${r.id}`,
          status: r.passed ? "success" : "failed",
          created_at: r.at,
          updated_at: r.at,
        }));
    }
    // Its one check stands with the commit.
    if (what === "pipelines" && ["jobs", "bridges"].includes(rest[1]!)) return [];
    if (what !== "merge_requests") throw new Refused(404);

    if (!rest.length && method === "POST") {
      const { source_branch, target_branch, title } = body as Merge;
      await Promise.all([head(source_branch), head(target_branch)]);
      const made = {
        iid: state.merges.length + 1,
        source_branch,
        target_branch,
        title,
        merged: null,
      };
      state.merges.push(made);
      save();
      return view(made, origin);
    }
    if (!rest.length)
      return Promise.all(
        state.merges
          .filter(
            (m) => !query.has("source_branch") || m.source_branch === query.get("source_branch"),
          )
          .map((m) => view(m, origin)),
      );
    const one = state.merges.find((m) => String(m.iid) === rest[0]);
    if (!one) throw new Refused(404);
    if (["reviewers", "discussions"].includes(rest[1]!)) return [];
    if (rest[1] === undefined) return view(one, origin);
    const [target, sha] = await Promise.all([head(one.target_branch), head(one.source_branch)]);
    if (rest[1] === "diffs") {
      const names = await git("diff", "--name-only", "-z", "--no-renames", `${target}...${sha}`);
      return Promise.all(
        names
          .split("\0")
          .filter(Boolean)
          .map(async (name) => ({
            old_path: name,
            new_path: name,
            diff: await git("diff", "--no-renames", `${target}...${sha}`, "--", name),
          })),
      );
    }
    if (rest[1] !== "merge" || method !== "PUT") throw new Refused(404);
    const asked = body as { sha: string; squash: boolean };
    const tree = !one.merged && asked.sha === sha && (await merged(target, sha));
    if (!tree) throw new Refused(409);
    const parents = (asked.squash ? [target] : [target, sha]).flatMap((p) => ["-p", p]);
    const commit = await git("commit-tree", tree, ...parents, "-m", one.title);
    await git("update-ref", `refs/heads/${one.target_branch}`, commit, target);
    one.merged = { head: sha, commit };
    save();
    return view(one, origin);
  };
}

/** Git's own server program and that API behind HTTP, on loopback only. */
export async function serveSample(root: string, port: number, check: Check | null = null) {
  mkdirSync(root, { recursive: true });
  await make(root);
  const api = gitlab(root, check);
  const server = createServer(async (request, response) => {
    const { pathname, search, searchParams } = new URL(request.url!, "http://localhost");
    if (pathname.startsWith("/api/v4/projects")) {
      try {
        const path = pathname.split("/").slice(4).map(decodeURIComponent);
        const sent = await text(request);
        const body = sent ? JSON.parse(sent) : null;
        const origin = `http://${request.headers.host}`;
        const said = await api(request.method!, path, searchParams, body, origin);
        response.setHeader("content-type", "application/json").end(JSON.stringify(said));
      } catch (error) {
        response.writeHead(error instanceof Refused ? error.status : 500).end();
      }
      return;
    }
    const child = spawn("git", ["http-backend"], {
      env: {
        PATH: process.env.PATH,
        HOME: root,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: decodeURIComponent(pathname),
        QUERY_STRING: search.slice(1),
        REQUEST_METHOD: request.method,
        CONTENT_TYPE: request.headers["content-type"] ?? "",
        HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "",
        GIT_PROTOCOL: String(request.headers["git-protocol"] ?? ""),
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    child.stdin.on("error", () => {});
    child.on("error", () => response.writeHead(500).end());
    request.pipe(child.stdin);
    const said = await buffer(child.stdout);
    const end = said.indexOf("\r\n\r\n");
    if (end < 0) return void response.writeHead(500).end();
    for (const line of said.toString("latin1", 0, end).split("\r\n")) {
      const at = line.indexOf(": ");
      const [name, value] = [line.slice(0, at), line.slice(at + 2)];
      if (name === "Status") response.statusCode = Number.parseInt(value);
      else response.setHeader(name, value);
    }
    response.end(said.subarray(end + 4));
  });
  // Not "localhost": without IPv6, as in most containers, Node listens on ::1 for it and connects to 127.0.0.1.
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const image = process.env.SHIFT_NODE_IMAGE;
  await serveSample(process.argv[2]!, Number(process.argv[3]), image ? inContainer(image) : null);
}
