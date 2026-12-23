// The small repository a trial starts with, its default branch broken, on this machine only: node sample.ts <folder> <port>
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { buffer } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { sample } from "@lictory/shift-contracts/sample";
import { must } from "./proc.ts";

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

/** Makes the repository once. What jobs pushed since stays. */
async function make(root: string): Promise<void> {
  const bare = join(root, `${sample.fullName}.git`);
  if (existsSync(bare)) return;
  const work = join(root, "start");
  const env = {
    PATH: process.env.PATH!,
    HOME: root,
    GIT_AUTHOR_NAME: "Lictory Shift",
    GIT_AUTHOR_EMAIL: "sample@localhost",
    GIT_COMMITTER_NAME: "Lictory Shift",
    GIT_COMMITTER_EMAIL: "sample@localhost",
  };
  const git = (...args: string[]) => must(["git", ...args], { cwd: work, env });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(work, name)), { recursive: true });
    writeFileSync(join(work, name), text);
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

/** Git's own server program behind HTTP, on loopback only. */
export async function serveSample(root: string, port: number) {
  mkdirSync(root, { recursive: true });
  await make(root);
  const server = createServer(async (request, response) => {
    const { pathname, search } = new URL(request.url!, "http://localhost");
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
  await new Promise<void>((resolve) => server.listen(port, "localhost", resolve));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await serveSample(process.argv[2]!, Number(process.argv[3]));
