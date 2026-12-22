import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sample } from "@lictory/shift-contracts/sample";
import { afterAll, expect, test } from "vitest";
import { plainEnvironment } from "./environment.ts";
import { must } from "./proc.ts";
import { serveSample } from "./sample.ts";

const root = mkdtempSync(join(tmpdir(), "shift-sample-"));
const env = {
  ...plainEnvironment(),
  HOME: root,
  GIT_AUTHOR_NAME: "A",
  GIT_AUTHOR_EMAIL: "a@example.test",
  GIT_COMMITTER_NAME: "A",
  GIT_COMMITTER_EMAIL: "a@example.test",
};
const server = await serveSample(join(root, "sample"), 0);
afterAll(() => server.close());

test("the sample repository is cloned, passes its tests, takes a branch and keeps it", async () => {
  const url = `http://localhost:${(server.address() as AddressInfo).port}/${sample.fullName}.git`;
  const work = join(root, "work");
  await must(["git", "clone", "--quiet", url, work], { env });
  expect(await must([process.execPath, "greet.js", "Ada"], { cwd: work, env })).toBe(
    "Hello, Ada!\n",
  );
  await must([process.execPath, "--test"], { cwd: work, env });
  writeFileSync(join(work, "README.md"), `${readFileSync(join(work, "README.md"), "utf8")}More\n`);
  await must(["git", "commit", "--quiet", "--all", "--message=More"], { cwd: work, env });
  await must(["git", "push", "--quiet", "origin", "HEAD:refs/heads/shift/try-1"], {
    cwd: work,
    env,
  });
  (await serveSample(join(root, "sample"), 0)).close();
  expect(await must(["git", "ls-remote", url], { env })).toContain("refs/heads/shift/try-1");
});
