import { assignedEnvironment, serviceVariables } from "@lictory/shift-contracts/environment";
import { expect, test } from "vitest";
import { devContainerImage, servicesOf } from "./setup.ts";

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
      { kind: "redis" },
    ],
  });
  expect(servicesOf(environment)).toMatchObject([
    { image: "postgis/postgis:17", port: 5432, environment: { POSTGRES_DB: "shop" }, user: null },
    { label: "minio/minio", port: 9000, user: null },
    { port: 6379, user: "redis" },
  ]);
});
