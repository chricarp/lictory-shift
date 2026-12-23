import { expect, test, onTestFinished } from "vitest";
import { openCodeHost, type HostCheck } from "../test/code-host.ts";
import { github, githubClient } from "./github.ts";
import { gitlab, gitlabClient } from "./gitlab.ts";

for (const kind of ["github", "gitlab"] as const) {
  test.each([
    ["failure", "success", false, "success"],
    ["success", "failure", false, "failure"],
    ["failure", "success", true, "failure"],
    ["failure", "pending", false, "pending"],
    ["success", "success", false, "success"],
  ] as const)(kind + " %s then %s, different workflow %s", async (first, last, different, want) => {
    const head = "a".repeat(40);
    const runs: HostCheck[] = [
      { name: "unit", conclusion: last, id: 22, run: 2, workflow: different ? 2 : 1 },
      { name: "unit", conclusion: first, id: 11, run: 1, workflow: 1 },
    ];
    const server = await openCodeHost(kind, {
      head: () => head,
      files: () => [],
      emails: () => [],
      checks: () => runs,
    });
    onTestFinished(() => server.close());
    const host =
      kind === "github"
        ? github(githubClient(server.baseUrl), "acme/demo")
        : gitlab(gitlabClient(server.baseUrl, "test"), "acme/demo");
    expect(await host.checks(head)).toMatchObject([{ name: "unit", conclusion: want }]);
    expect(server.state.lookups).toBe(first === last ? 0 : 1);
  });
}
