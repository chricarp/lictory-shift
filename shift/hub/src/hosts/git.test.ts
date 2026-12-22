import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { afterAll, expect, test } from "vitest";
import { project } from "../db/schema.ts";
import { saveConnection } from "../domain/connections.ts";
import { startJob } from "../domain/jobs.ts";
import { claim } from "../domain/leases.ts";
import { updateProject } from "../domain/projects.ts";
import { addNode, addOrganization, openWorld } from "../test/world.ts";
import { leaseCredential } from "./git.ts";

const { hub, app } = await openWorld();
const dir = await mkdtemp(join(tmpdir(), "shift-git-"));
const env = {
  PATH: process.env.PATH!,
  HOME: dir,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "A",
  GIT_AUTHOR_EMAIL: "a@example.test",
  GIT_COMMITTER_NAME: "A",
  GIT_COMMITTER_EMAIL: "a@example.test",
};
const git = async (...args: string[]) =>
  (await promisify(execFile)("git", args, { cwd: dir, env })).stdout.trim();
const at = (server: ReturnType<typeof createServer>) =>
  `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

/** A code host: one list of repositories, and git's own server. */
const host = createServer((req, res) => {
  if (req.url!.includes("/user/repos")) {
    const clone_url = `${at(host)}/acme/demo.git`;
    return res.end(JSON.stringify([{ full_name: "acme/demo", default_branch: "main", clone_url }]));
  }
  const [path, query = ""] = req.url!.split("?");
  const child = spawn("git", ["http-backend"], {
    env: {
      ...env,
      GIT_PROJECT_ROOT: dir,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: path!,
      QUERY_STRING: query,
      REQUEST_METHOD: req.method!,
      CONTENT_TYPE: req.headers["content-type"] ?? "",
      GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
      REMOTE_USER: "x",
    },
  });
  child.stdin.on("error", () => {});
  req.pipe(child.stdin);
  void buffer(child.stdout).then((said) => {
    const end = said.indexOf("\r\n\r\n");
    for (const line of said.toString("latin1", 0, end).split("\r\n")) {
      const [name, value] = line.split(": ") as [string, string];
      if (name === "Status") res.statusCode = Number.parseInt(value);
      else res.setHeader(name, value);
    }
    res.end(said.subarray(end + 4));
  });
}).listen(0, "127.0.0.1");
/** The hub, for git itself to talk to. */
const front = createServer(async (req, res) => {
  const body = req.method === "POST" ? await buffer(req) : null;
  const answer = await app.request(`http://shift.test${req.url}`, {
    method: req.method!,
    headers: req.headers as Record<string, string>,
    body: body && new Uint8Array(body),
  });
  res.writeHead(answer.status, Object.fromEntries(answer.headers));
  res.end(Buffer.from(await answer.arrayBuffer()));
}).listen(0, "127.0.0.1");
await Promise.all([once(host, "listening"), once(front, "listening")]);
afterAll(async () => {
  for (const server of [host, front]) {
    server.closeAllConnections();
    server.close();
  }
  await rm(dir, { recursive: true, force: true });
});

test("a node's credential pushes its job's branch and checkpoints, and no other", async () => {
  await git("init", "--quiet", "--bare", "--initial-branch=main", "acme/demo.git");
  await git("-C", "acme/demo.git", "config", "http.receivepack", "true");
  const org = await addOrganization(hub);
  const connection = await saveConnection(hub, org.owner, {
    kind: "github",
    name: "Host",
    config: { baseUrl: at(host) },
    secret: randomUUID(),
  });
  await updateProject(hub, org.owner, org.project.id, {
    name: org.project.name,
    key: org.project.key,
    defaultProfileId: org.profileId,
    repository: {
      connectionId: connection.id,
      fullName: "acme/demo",
      cloneUrl: `${at(host)}/acme/demo.git`,
    },
  });
  await startJob(hub, org.owner, { projectId: org.project.id, title: "T", task: "T" });
  const { node } = await addNode(hub, org.owner, org.poolId);
  const { attemptId, job, repository } = (await claim(hub, node))!;
  const [row] = await hub.db.select().from(project).where(eq(project.id, org.project.id));
  const { username, password } = leaseCredential(hub, row!, attemptId, "publish")!;
  const remote = new URL(at(front) + new URL(repository.cloneUrl).pathname);
  Object.assign(remote, { username, password });

  await git("init", "--quiet", "work");
  const push = (...refs: string[]) =>
    git("-C", "work", "push", remote.href, ...refs.map((ref) => `HEAD:${ref}`));
  await git("-C", "work", "commit", "--quiet", "--allow-empty", "--message=one");
  const own = `refs/heads/${repository.branch}`;
  await push(own);
  await push(`refs/lictory-shift/${job.id}/1/1`);
  for (const refs of [
    ["refs/heads/main"],
    ["refs/tags/v1"],
    ["refs/lictory-shift/another/1/1"],
    [`${own}/more`],
    [`refs/lictory-shift/${job.id}/1/2`, "refs/heads/main"],
  ])
    await expect(push(...refs)).rejects.toThrow("403");
  expect(
    (await git("-C", "acme/demo.git", "for-each-ref", "--format=%(refname)")).split("\n"),
  ).toEqual([own, `refs/lictory-shift/${job.id}/1/1`]);
  // More than git sends in one piece: it asks first with an empty push.
  await git("-C", "work", "config", "http.postBuffer", "1000");
  await git(
    "-C",
    "work",
    "commit",
    "--quiet",
    "--allow-empty",
    `--message=${randomBytes(9000).toString("hex")}`,
  );
  await push(own);

  const raw = (body: string) =>
    app.request(`${repository.cloneUrl}/git-receive-pack`, {
      method: "POST",
      headers: { authorization: `Basic ${btoa(`${username}:${password}`)}` },
      body,
    });
  for (const body of [
    "",
    "00",
    "zzzz",
    "0001",
    "0004",
    "ffff",
    "0009main",
    "0010push-cert\0\n0000",
  ])
    expect((await raw(body)).status, body).toBe(403);
});
