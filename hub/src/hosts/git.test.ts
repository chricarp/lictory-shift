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
import { job, project } from "../db/schema.ts";
import { saveConnection } from "../domain/connections.ts";
import { startJob } from "../domain/jobs.ts";
import { claim } from "../domain/leases.ts";
import { addProject, updateProject } from "../domain/projects.ts";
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
  if (path!.startsWith("/acme/private.git") && !req.headers.authorization)
    return res.writeHead(401).end();
  if (path!.startsWith("/acme/old.git"))
    return res.writeHead(301, { location: req.url!.replace("old", "trunk") }).end();
  if (path!.startsWith("/acme/page")) return res.end("<html>A page, and no repository.</html>");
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
  await git("init", "--quiet", "--initial-branch=main", "work");
  await git("-C", "work", "commit", "--quiet", "--allow-empty", "--message=one");
  await git("-C", "work", "push", "--quiet", "../acme/demo.git", "main");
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
    defaultAgentId: org.agentId,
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

  const push = (...refs: string[]) =>
    git("-C", "work", "push", remote.href, ...refs.map((ref) => `HEAD:${ref}`));
  await git("-C", "work", "commit", "--quiet", "--allow-empty", "--message=two");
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
  await expect(git("-C", "work", "push", remote.href, `:${own}`)).rejects.toThrow("403");
  expect(
    (await git("-C", "acme/demo.git", "for-each-ref", "--format=%(refname)")).split("\n"),
  ).toEqual([own, "refs/heads/main", `refs/lictory-shift/${job.id}/1/1`].toSorted());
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

test("a project is added with what its repository says, or not at all", async () => {
  const org = await addOrganization(hub);
  for (const [name, branch] of [
    ["trunk", "trunk"],
    ["empty", "main"],
    ["private", "develop"],
  ])
    await git("init", "--quiet", "--bare", `--initial-branch=${branch}`, `acme/${name}.git`);
  await git("init", "--quiet", "--initial-branch=trunk", "seed");
  await git("-C", "seed", "commit", "--quiet", "--allow-empty", "--message=one");
  await git("-C", "seed", "push", "--quiet", "../acme/trunk.git", "trunk", "trunk:release");
  await git("-C", "seed", "push", "--quiet", "../acme/private.git", "trunk:develop");

  let count = 0;
  const add = (repository: string, more: object = {}, by = org.owner) =>
    addProject(hub, by, {
      name: `P${++count}`,
      key: `P${count}`,
      repository: {
        connectionId: null,
        fullName: `acme/${repository}`,
        cloneUrl: `${at(host)}/acme/${repository}.git`,
        ...more,
      },
    });
  expect((await add("trunk")).defaultBranch).toBe("trunk");
  expect((await add("trunk", { defaultBranch: "release" })).defaultBranch).toBe("release");
  // The host's newer name for it is taken over.
  const moved = await add("old");
  expect(moved.cloneUrl).toBe(`${at(host)}/acme/trunk.git`);

  for (const [name, more, why] of [
    ["trunk", { defaultBranch: "main" }, "no branch main"],
    ["nothing", {}, "no public repository"],
    ["private", {}, "no public repository"],
    ["empty", {}, "is empty"],
    ["page", {}, "No git repository"],
    ["trunk", { cloneUrl: "http://127.0.0.1:9/acme/trunk.git" }, "cannot reach"],
  ] as const)
    await expect(add(name, more)).rejects.toMatchObject({
      kind: "invalid",
      message: expect.stringContaining(why),
    });
  // Someone who may not connect code hosts does not get to look around inside the network.
  const member = { ...org.owner, role: "member" } as typeof org.owner;
  await expect(add("trunk", {}, member)).rejects.toThrow("inside your network");

  const connection = await saveConnection(hub, org.owner, {
    kind: "github",
    name: "Host",
    config: { baseUrl: at(host) },
    secret: randomUUID(),
  });
  const own = await add("private", { connectionId: connection.id });
  expect(own.defaultBranch).toBe("develop");
});

test("correcting a project corrects its jobs that never began", async () => {
  const org = await addOrganization(hub);
  const start = async () =>
    (await startJob(hub, org.owner, { projectId: org.project.id, title: "T", task: "T" })).job.id;
  const [begun, waiting] = [await start(), await start()];
  const base = async (id: string) =>
    (await hub.db.select().from(job).where(eq(job.id, id)))[0]!.baseBranch;
  const point = (name: string, connectionId: string | null = null, defaultBranch = "main") =>
    updateProject(hub, org.owner, org.project.id, {
      name: org.project.name,
      key: org.project.key,
      defaultAgentId: org.agentId,
      repository: {
        connectionId,
        fullName: `acme/${name}`,
        cloneUrl: `${at(host)}/acme/${name}.git`,
        defaultBranch,
      },
    });
  await expect(point("nothing")).rejects.toThrow("no public repository");
  expect(await base(waiting)).toBe("main");
  // The form still says main, which was the old repository's: the new one has its own.
  await point("trunk");
  expect(await base(waiting)).toBe("trunk");

  await hub.db
    .update(job)
    .set({ baseSha: "a".repeat(40) })
    .where(eq(job.id, begun));
  const connection = await saveConnection(hub, org.owner, {
    kind: "github",
    name: "Host",
    config: { baseUrl: at(host) },
    secret: randomUUID(),
  });
  await expect(point("private", connection.id, "develop")).rejects.toMatchObject({
    kind: "conflict",
  });
});
