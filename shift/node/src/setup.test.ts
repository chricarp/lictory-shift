import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assignedEnvironment } from "@lictory/shift-contracts/environment";
import { expect, test } from "vitest";
import { processHost } from "./sandbox/process.ts";
import { devContainerImage, forgetSetupSecrets, servicesOf } from "./setup.ts";
import { folder } from "./test/host.ts";

test("a dev container's image is found among comments, and nothing else counts as one", () => {
  expect(
    devContainerImage(`{
      // "image": "not-this-one"
      "name": "Shop // main", /* the usual */
      "image": "mcr.microsoft.com/devcontainers/typescript-node:22",
      "forwardPorts": [3000,],
    }`),
  ).toBe("mcr.microsoft.com/devcontainers/typescript-node:22");
  for (const text of [
    "",
    "[]",
    "null",
    "{",
    '{"build":{}}',
    '{"image":"--privileged"}',
    '{"image":7}',
  ])
    expect(devContainerImage(text)).toBeNull();
});

test("a service has its kind's image, port and settings unless the project says otherwise", () => {
  const environment = assignedEnvironment.parse({
    services: [
      { kind: "postgres", image: "postgis/postgis:17", environment: { POSTGRES_DB: "shop" } },
      { kind: "image", image: "minio/minio", port: 9000 },
    ],
  });
  expect(servicesOf(environment)).toMatchObject([
    { image: "postgis/postgis:17", port: 5432, environment: { POSTGRES_DB: "shop" } },
    { label: "minio/minio", port: 9000 },
  ]);
});

test("after setup no process and no file has the setup's secrets any more", async () => {
  const host = processHost({ dir: join(folder(), "attempts"), nodeId: "n", engine: "none" });
  const sandbox = await host.open("att-setup");
  const environment = assignedEnvironment.parse({
    secrets: [
      { name: "NPM_TOKEN", value: "npm-token-0123456789", scope: "setup" },
      { name: "API_KEY", value: "api-key-0123456789", scope: "agent" },
    ],
  });
  const { home, workspace } = sandbox.paths;
  try {
    writeFileSync(join(home, ".npmrc"), "//registry/:_authToken=npm-token-0123456789\n");
    mkdirSync(join(workspace, "config"));
    writeFileSync(join(workspace, "config/local.env"), "API_KEY=api-key-0123456789\n");
    await sandbox.run(["sh", "-c", "setsid sleep 60 >/dev/null 2>&1 &"], {
      env: { NPM_TOKEN: "npm-token-0123456789" },
    });
    await sandbox.run(["sh", "-c", "setsid sleep 61 >/dev/null 2>&1 &"]);
    const said = await forgetSetupSecrets(sandbox, environment, new AbortController().signal);
    expect(said).toContain("~/.npmrc");
    expect(readFileSync(join(home, ".npmrc"), "utf8")).not.toContain("npm-token");
    expect(readFileSync(join(workspace, "config/local.env"), "utf8")).toContain("api-key-");
    const left = `for p in /proc/[0-9]*; do tr '\\0' '\\n' < $p/environ 2>/dev/null | grep -qx SHIFT_ATTEMPT=att-setup && tr '\\0' ' ' < $p/cmdline; done; true`;
    const { stdout } = await sandbox.run(["sh", "-c", left]);
    expect(stdout).toContain("sleep 61");
    expect(stdout).not.toContain("sleep 60");
  } finally {
    await sandbox.destroy();
  }
});
