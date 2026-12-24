import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sample } from "@lictory/shift-contracts/sample";
import { gitlab, gitlabClient, gitlabRepositories } from "@lictory/shift-hub/hosts/gitlab";
import { snapshot } from "@lictory/shift-hub/hosts/snapshot";
import { plainEnvironment } from "@lictory/shift-node/environment";
import { must } from "@lictory/shift-node/proc";
import { serveSample, type Check } from "@lictory/shift-node/sample";
import { afterAll, expect, test } from "vitest";

const root = mkdtempSync(join(tmpdir(), "shift-trial-"));
const env = {
  ...plainEnvironment(),
  HOME: root,
  GIT_AUTHOR_NAME: "A",
  GIT_AUTHOR_EMAIL: "a@example.test",
  GIT_COMMITTER_NAME: "A",
  GIT_COMMITTER_EMAIL: "a@example.test",
};
/** The broken commit moved the default out of the function's parameters. */
const check: Check = async (bare, sha) => {
  const text = await must(["git", "--git-dir", bare, "show", `${sha}:greet.js`], { env });
  return { passed: text.includes('name = "world"'), output: "greets everyone without one" };
};
const server = await serveSample(join(root, "sample"), 0, check);
afterAll(() => server.close());

test("a change to the sample goes through the same host as every other, and mends its main", async () => {
  const origin = `http://localhost:${(server.address() as AddressInfo).port}`;
  const client = () => gitlabClient(origin, "synthetic");
  const host = () => gitlab(client(), sample.fullName);
  const [repository] = await gitlabRepositories(client());
  expect(repository).toMatchObject({ fullName: sample.fullName, canPush: true });
  const [red] = await host().runs("main");
  expect(red).toMatchObject({ state: "failed" });
  expect(await host().failures(red!)).toMatchObject([
    { name: "npm test", detail: expect.stringContaining("greets everyone") },
  ]);
  await expect(host().rerun(red!)).rejects.toMatchObject({ status: 404 });

  const work = join(root, "work");
  const git = (...args: string[]) => must(["git", ...args], { cwd: work, env });
  await must(["git", "clone", "--quiet", repository!.cloneUrl, work], { env });
  await git("switch", "--quiet", "-c", "shift/try-1");
  await git("revert", "--no-edit", "HEAD");
  await git("push", "--quiet", "origin", "shift/try-1");
  const head = (await git("rev-parse", "HEAD")).trim();
  const open = () => host().findOrCreate("shift/try-1", "main", "Mend it", "", head);
  const number = await open();
  expect(await open()).toBe(number);
  const about = {
    p: { policy: { reviewAgentId: null, intake: { enabled: false, labels: [] } } },
    j: { branch: "shift/try-1", baseBranch: "main" },
    c: { headSha: head, pull: null, observedAt: null },
  } as unknown as Parameters<typeof snapshot>[1];
  expect(await snapshot(host(), about, number)).toMatchObject({
    pull: { state: "open", headSha: head },
    proof: [{ kind: "check", name: "npm test", conclusion: "success" }],
    files: ["greet.js"],
  });

  await expect(host().merge(number, "f".repeat(40), "merge")).rejects.toMatchObject({
    status: 409,
  });
  await host().merge(number, head, "merge");
  const pull = await host().read(number, "shift/try-1", "main");
  expect(pull).toMatchObject({ state: "merged", headSha: head });
  expect(await host().runs("main")).toMatchObject([
    { state: "passed", head: pull.mergedSha },
    { state: "failed", head: red!.head },
  ]);
  // The machine starts again, and nothing is forgotten.
  const again = await serveSample(join(root, "sample"), 0, check);
  const url = `http://localhost:${(again.address() as AddressInfo).port}`;
  expect(await gitlab(gitlabClient(url, "synthetic"), sample.fullName).runs("main")).toHaveLength(
    2,
  );
  again.close();
});
