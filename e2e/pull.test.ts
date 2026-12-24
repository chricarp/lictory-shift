import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { start } from "@lictory/shift-hub/domain/adopt";
import { saveConnection } from "@lictory/shift-hub/domain/connections";
import { createProject } from "@lictory/shift-hub/domain/projects";
import { openCodeHost } from "@lictory/shift-hub/test/code-host";
import { folder, git, serve } from "@lictory/shift-node/test/host";
import { expect, onTestFinished, test } from "vitest";
import { openFactory, script, until } from "./world.ts";

const factory = await openFactory(30);
await factory.node("node");

/** A project on a host, with a red pull request a person made there. */
async function open(kind: "github" | "gitlab", key: string) {
  const { hub, org } = factory;
  const dir = folder();
  const token = randomBytes(16).toString("hex");
  const username = kind === "github" ? "x-access-token" : "oauth2";
  const repository = await serve(dir, { username, password: token });
  const [seed, bare] = [join(dir, "seed"), join(dir, "acme/host.git")];
  const commit = (sum: string, message: string) => {
    writeFileSync(join(seed, "sum.txt"), `${sum}\n`);
    git(seed, "add", "--all");
    git(seed, "commit", "--quiet", "--message", message);
    return git(seed, "rev-parse", "HEAD");
  };
  git(dir, "init", "--quiet", "--initial-branch=main", seed);
  const main = commit("1", "Start");
  git(seed, "checkout", "--quiet", "-b", "ada/refunds");
  commit("1.5", "Half of it");
  const theirs = commit("2", "Add refunds");
  git(seed, "checkout", "--quiet", "main");
  git(dir, "clone", "--quiet", "--bare", seed, bare);

  const sum = (sha: string) => git(bare, "show", `${sha}:sum.txt`);
  const host = await openCodeHost(
    kind,
    {
      head: (branch) => git(bare, "for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`),
      files: () => ["sum.txt"],
      emails: ({ base, branch }) =>
        git(bare, "log", "--format=%ae", `${base}..${branch}`).split("\n"),
      checks: (sha) => [
        sum(sha) === "3"
          ? { name: "unit", conclusion: "success" }
          : { name: "unit", conclusion: "failure", text: `expected 3, got ${sum(sha)}` },
      ],
    },
    {
      repository: "acme/host",
      otherwise: (req, res) => {
        const { hostname, port } = new URL(repository.url);
        const { method, headers, url: path } = req;
        const to = request({ hostname, port, method, headers, path }, (answer) => {
          res.writeHead(answer.statusCode!, answer.headers);
          answer.pipe(res);
        });
        req.pipe(to);
      },
    },
  );
  onTestFinished(() => host.close());
  const pull = host.open({ branch: "ada/refunds" });
  const connection = await saveConnection(hub, org.owner, {
    kind,
    name: key,
    config: { baseUrl: host.baseUrl },
    secret: token,
  });
  const project = await createProject(hub, org.owner, {
    name: key,
    key,
    defaultAgentId: org.agentId,
    repository: { connectionId: connection.id, ...host.repository },
    policy: { requiredChecks: ["unit"], mergeBy: "shift" },
  });

  const repair = async (run: string) => {
    const { job } = await start(hub, org.owner, {
      projectId: project.id,
      pull: pull.number,
      task: script([{ run }]),
    });
    return job.id;
  };
  return { seed, bare, main, theirs, commit, sum, host, pull, repair };
}
const passed = (id: string) =>
  until(
    "the checks to pass on its head",
    async () => {
      const now = await factory.job(id);
      if (now.state === "failed") throw new Error(now.error ?? "failed");
      return now.state === "completed" && now.change.checks === "passed" && now;
    },
    120_000,
  );

test.each(["github", "gitlab"] as const)(
  "a red pull request a person made on %s is repaired and otherwise left alone",
  async (kind) => {
    const { bare, main, theirs, sum, host, pull, repair } = await open(
      kind,
      kind === "github" ? "HUB" : "LAB",
    );
    // The first round is still wrong. The second is sent back by CI.
    const view = await passed(
      await repair(`if [ "$(cat sum.txt)" = 2 ]; then echo 4 > sum.txt; git commit -qam Mine
        else echo 3 > sum.txt; git commit -qam Fix; fi`),
    );

    const head = git(bare, "rev-parse", "ada/refunds");
    expect(view.change).toMatchObject({ number: pull.number, headSha: head, state: "open" });
    expect(sum(head)).toBe("3");
    expect(git(bare, "merge-base", theirs, head)).toBe(theirs);
    expect(git(bare, "rev-list", "--first-parent", "--count", `${theirs}..${head}`)).toBe("2");
    // The hub posts it with a queue of its own.
    await until("the comment", () => pull.comments[0]?.body.includes(head.slice(0, 7)));
    expect(pull.comments).toHaveLength(1);
    expect(host.state.writes).toEqual([]);
    expect(pull).toMatchObject({ state: "open", title: "Add refunds", branch: "ada/refunds" });
    expect(git(bare, "for-each-ref", "--format=%(refname)", "refs/heads").split("\n")).toEqual([
      "refs/heads/ada/refunds",
      "refs/heads/main",
    ]);
    expect(git(bare, "rev-parse", "main")).toBe(main);
  },
);

test("a commit its author pushes meanwhile is kept, and the agent goes on from there", async () => {
  const { seed, bare, commit, sum, repair } = await open("github", "BUSY");
  const id = await repair(`if [ -e more.txt ]; then echo 3 > sum.txt; git commit -qam Fix
    else echo 4 > sum.txt; git commit -qam Mine; sleep 3; fi`);
  await until(
    "the agent to work",
    async () => (await factory.events(id)).some((e) => e.data.phase === "working"),
    120_000,
  );
  git(seed, "checkout", "--quiet", "ada/refunds");
  writeFileSync(join(seed, "more.txt"), "more\n");
  const newer = commit("2", "Another file");
  git(seed, "push", "--quiet", bare, "ada/refunds");
  await passed(id);
  const head = git(bare, "rev-parse", "ada/refunds");
  expect(sum(head)).toBe("3");
  expect(git(bare, "merge-base", newer, head)).toBe(newer);
});
