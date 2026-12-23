import { join } from "node:path";
import { assignedEnvironment, serviceVariables } from "@lictory/shift-contracts/environment";
import { expect, test } from "vitest";
import { processHost } from "./sandbox/process.ts";
import { devContainerImage, forgetSetupSecrets, servicesOf } from "./setup.ts";
import { folder } from "./test/host.ts";

test("a job finds a service where its project put it", () => {
  const { services } = assignedEnvironment.parse({
    services: [
      { kind: "postgres", port: 5544, environment: { PGPORT: "5544", POSTGRES_USER: "ada@shop" } },
      { kind: "mysql", environment: { MYSQL_DATABASE: "shop" } },
      { kind: "redis" },
    ],
  });
  expect(serviceVariables(services)).toMatchObject({
    DATABASE_URL: "postgres://ada%40shop:postgres@127.0.0.1:5544/ada%40shop",
    PGPORT: "5544",
    PGUSER: "ada@shop",
    PGDATABASE: "ada@shop",
    MYSQL_URL: "mysql://root:mysql@127.0.0.1:3306/shop",
    REDIS_URL: "redis://127.0.0.1:6379",
  });
});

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

test("after setup no process has the setup's secrets any more", async () => {
  const host = processHost({ dir: join(folder(), "attempts"), nodeId: "n", engine: "none" });
  const sandbox = await host.open("att-setup");
  const environment = assignedEnvironment.parse({
    secrets: [
      { name: "NPM_TOKEN", value: "npm-token-0123456789", scope: "setup" },
      { name: "API_KEY", value: "api-key-0123456789", scope: "agent" },
    ],
  });
  try {
    await sandbox.run(["sh", "-c", "setsid sleep 60 >/dev/null 2>&1 &"], {
      env: { NPM_TOKEN: "npm-token-0123456789" },
    });
    await sandbox.run(["sh", "-c", "setsid sleep 61 >/dev/null 2>&1 &"]);
    const said = await forgetSetupSecrets(sandbox, environment, new AbortController().signal);
    expect(said).toBeTruthy();
    const left = `for p in /proc/[0-9]*; do tr '\\0' '\\n' < $p/environ 2>/dev/null | grep -qx SHIFT_ATTEMPT=att-setup && tr '\\0' ' ' < $p/cmdline; done; true`;
    const { stdout } = await sandbox.run(["sh", "-c", left]);
    expect(stdout).toContain("sleep 61");
    expect(stdout).not.toContain("sleep 60");
  } finally {
    await sandbox.destroy();
  }
});
