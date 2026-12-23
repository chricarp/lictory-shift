import { expect, onTestFinished, test } from "vitest";
import { openCodeHost, type HostCheck, type HostPull } from "../test/code-host.ts";
import { gitlab, gitlabClient } from "./gitlab.ts";

// As GitLab 19.7 answered.
const [A, MAIN] = ["a".repeat(40), "b".repeat(40)];
async function open(over: Partial<HostPull> = {}, files = ["src/refund.ts"]) {
  const world = { checks: [] as HostCheck[], files };
  const server = await openCodeHost("gitlab", {
    head: (branch) => (branch === "main" ? MAIN : A),
    files: () => world.files,
    emails: () => [],
    checks: () => world.checks,
  });
  onTestFinished(() => server.close());
  const pull = server.open(over);
  /** Each look at a merge request is a new one. */
  const look = async () => {
    const host = gitlab(gitlabClient(server.baseUrl, "test"), "acme/demo");
    const { headSha } = await host.read(pull.number, pull.branch, null);
    return { host, headSha, checks: await host.checks(headSha) };
  };
  return { world, state: server.state, pull, look };
}

test("a merge request that was opened just now is not ready to be read, and that is no fault", async () => {
  const t = await open({ preparing: true });
  await expect(t.look()).rejects.toMatchObject({ kind: "conflict" });
  t.pull.preparing = false;
  const { host, headSha } = await t.look();
  expect((await host.compare(12, headSha, false)).files).toEqual(["src/refund.ts"]);
});

test("a merge request without changes can be read", async () => {
  const { host, headSha } = await (await open({}, [])).look();
  expect((await host.compare(12, headSha, true)).files).toEqual([]);
});

test("Shift says in the pipeline people see that a change may merge, and never turns it red to say it waits", async () => {
  const t = await open();
  const say = async (passed: boolean) => {
    const { host, headSha } = await t.look();
    await host.status(headSha, passed, "https://shift.example.test/jobs/1");
    return t.state.statuses.map((s) => [s.pipeline, s.state]);
  };
  expect(await say(false)).toEqual([]);
  // Approved before the pipeline was there. GitLab makes one of its own for it.
  expect(await say(true)).toEqual([[null, "success"]]);
  t.world.checks = [{ name: "unit", conclusion: "success", id: 11, run: 7 }];
  expect(await say(true)).toEqual([
    [null, "success"],
    [7, "success"],
  ]);
  expect(await say(false)).toContainEqual([7, "failed"]);
  expect(await say(true)).toContainEqual([7, "success"]);
});

test("the log of a job comes without the runner's times and folding marks", async () => {
  const t = await open();
  const log = [
    "2026-12-23T12:59:28.100000Z 00O $ sh ci/unit.sh",
    "2026-12-23T12:59:28.200000Z 01E refund: expected 42, got 41",
    "2026-12-23T12:59:28.521083Z 00O section_start:1798030768:cleanup_file_variables\r",
    "2026-12-23T12:59:28.521091Z 00O+Cleaning up project directory",
    "2026-12-23T12:59:28.561877Z 00O ERROR: Job failed: exit status 1",
  ].join("\n");
  t.world.checks = [{ name: "unit", conclusion: "failure", id: 11, log }];
  expect((await t.look()).checks[0]!.detail).toBe(
    "$ sh ci/unit.sh\nrefund: expected 42, got 41\nCleaning up project directory\nERROR: Job failed: exit status 1",
  );
});

test("a check of GitLab's own leads to its pipeline", async () => {
  const t = await open();
  t.world.checks = [{ name: "unit", conclusion: "failure", id: 11, run: 7 }];
  expect((await t.look()).checks[0]!.url).toMatch(/^http.+\/acme\/demo\/-\/pipelines\/7$/);
});
