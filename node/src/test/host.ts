import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { authorization, type GitCredential, type Host } from "../git.ts";

const environment = {
  PATH: process.env.PATH!,
  // GitHub's machines install Git LFS for the whole system.
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Ada",
  GIT_AUTHOR_EMAIL: "ada@example.test",
  GIT_COMMITTER_NAME: "Ada",
  GIT_COMMITTER_EMAIL: "ada@example.test",
};
export const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: environment,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

export function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "shift-node-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

/** An engine that only says its version, with the places Shift changes unless it is from another time. */
export function engine(dir = folder(), fits = true): string {
  const places = {
    orchestrationInstructions:
      "const t3CodeOrchestrationSections=( <pull_request_linking></pull_request_linking> You can embed images, video</runtime_info>, or optional tools like `preview_*`)",
    server: "addTool:a(function*(b){",
    ClaudeAdapter: "function summarizeClaudeToolRequest(a,b){",
  };
  for (const [name, text] of Object.entries(places))
    writeFileSync(join(dir, `${name}-x.mjs`), fits ? text : "");
  writeFileSync(join(dir, "engine.mjs"), 'console.log("engine v1.0.0")');
  return join(dir, "engine.mjs");
}

/** A `docker` that says what Docker would, or that nobody is there while the file `away` exists. */
export function docker(): { path: string; away: string } {
  const path = folder();
  const away = join(path, "away");
  const script = `#!/bin/sh
if [ -e '${away}' ]; then echo "Cannot connect to the Docker daemon." >&2; exit 1; fi
case "$*" in
  version*) echo 29.0.0 ;;
  *" df "*) echo "/dev/disk 999999999 1 999999998 1% /shift" ;;
  *" id "*) echo 1000 ;;
  *" --version") echo 1.0.0 ;;
esac
`;
  writeFileSync(join(path, "docker"), script, { mode: 0o755 });
  return { path, away };
}

/** A bare repository with one commit on `main`, and a clone to add more from. */
export function repository(dir = folder()) {
  const seed = join(dir, "seed");
  const bare = join(dir, "host.git");
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", seed], { env: environment });
  writeFileSync(join(seed, "README.md"), "# Payments\n");
  git(seed, "add", "--all");
  git(seed, "commit", "--quiet", "--message", "Start");
  git(dir, "clone", "--quiet", "--bare", seed, bare);
  git(seed, "remote", "add", "origin", bare);
  return {
    dir,
    seed,
    bare,
    url: `file://${bare}`,
    /** Commits a file on `branch` of the host, from `from`. */
    commit(branch: string, name: string, text: string, from = "main"): string {
      git(seed, "checkout", "--quiet", "-B", branch, from);
      writeFileSync(join(seed, name), text);
      git(seed, "add", "--all");
      git(seed, "commit", "--quiet", "--message", `Add ${name}`);
      git(seed, "push", "--quiet", "origin", `+${branch}:${branch}`);
      return git(seed, "rev-parse", "HEAD");
    },
    has: (ref: string) => git(bare, "for-each-ref", "--format=%(objectname)", ref),
  };
}

/** Serves the folder over HTTP to whoever has the credential, as a code host does. */
export async function serve(
  dir: string,
  credential: NonNullable<GitCredential>,
  /** True: this answer gets lost after the request was carried out. */
  lose: (req: IncomingMessage) => boolean = () => false,
  /** Answers some requests in git's place, or takes them and never answers. */
  before: (req: IncomingMessage, res: ServerResponse) => boolean = () => false,
): Promise<Host & { onRequest(look: () => void): void }> {
  let look = () => {};
  const backend = (req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.authorization !== authorization(credential))
      return res.writeHead(401, { "www-authenticate": "Basic" }).end();
    look();
    if (before(req, res)) return;
    const [path, query = ""] = req.url!.split("?");
    const child = spawn("git", ["http-backend"], {
      env: {
        ...environment,
        GIT_PROJECT_ROOT: dir,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: path!,
        QUERY_STRING: query,
        REQUEST_METHOD: req.method!,
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        ...(req.headers["content-encoding"] && {
          HTTP_CONTENT_ENCODING: req.headers["content-encoding"],
        }),
        ...(req.headers["git-protocol"] && { GIT_PROTOCOL: String(req.headers["git-protocol"]) }),
        REMOTE_USER: "shift",
      },
    });
    req.pipe(child.stdin);
    child.stdin.on("error", () => {});
    const out: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.once("close", () => {
      if (lose(req)) return res.destroy();
      const whole = Buffer.concat(out);
      const end = whole.indexOf("\r\n\r\n");
      const headers = whole
        .subarray(0, end)
        .toString()
        .split("\r\n")
        .map((l) => l.split(": ") as [string, string]);
      const status = headers.find(([name]) => name === "Status")?.[1];
      res.writeHead(
        status ? Number.parseInt(status) : 200,
        Object.fromEntries(headers.filter(([n]) => n !== "Status")),
      );
      res.end(whole.subarray(end + 4));
    });
  };
  const server = createServer(backend);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/host.git`,
    credential,
    onRequest: (next) => (look = next),
  };
}
