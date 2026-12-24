import { spawnSync } from "node:child_process";
import { appendFileSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { expect, test } from "vitest";
import { LEFT, marksOf, search, without } from "./leaks.ts";
import { folder } from "./test/host.ts";

const value = 'p@ss/word(1)+"x"?';
const marks = marksOf([{ name: "TOKEN", value }]);
const finds = async (text: string | Buffer, some = marks, size = 1 << 16) => {
  const bytes = Buffer.from(text as string);
  const pieces = Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) =>
    bytes.subarray(i * size, (i + 1) * size),
  );
  return (await search(Readable.from(pieces), some)).length > 0;
};
const base64 = (text: string) => Buffer.from(text).toString("base64");

test("a secret is found in every form that configuration has it in", async () => {
  const url = encodeURIComponent(value);
  for (const text of [
    value,
    `https://x:${url}@git.test/`,
    `https://x:${url.replace(/[()]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}@git.test/`,
    JSON.stringify({ value }),
    base64(value),
    base64(value + "\n"),
    base64(`a:${value}`),
    base64(`ab:${value}`),
    base64(`abc:${value}`),
    Buffer.from(`ab:${value}!`).toString("base64url"),
  ]) {
    expect(await finds(`before ${text} after`), text).toBe(true);
    expect(await finds(without(Buffer.from(`before ${text} after`), marks)), text).toBe(false);
  }
  expect(await finds("p@ss/word")).toBe(false);
});

test("where two pieces of a stream meet nothing is missed", async () => {
  for (let size = 1; size < 40; size += 3)
    expect(await finds(`${"x".repeat(30)}${value}${"y".repeat(30)}`, marks, size)).toBe(true);
});

test("a key file is found by its own lines, also unpacked, and not by what all of them have", async () => {
  const line = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj";
  const pem = `-----BEGIN PRIVATE KEY-----\n${line}\n-----END PRIVATE KEY-----\n`;
  const account = JSON.stringify(
    {
      type: "service_account",
      private_key: pem,
      token_uri: "https://oauth2.googleapis.com/token",
      auth_provider_x509_cert_url: "https://www.googleapis.com/oauth2/v1/certs",
    },
    null,
    2,
  );
  for (const secret of [pem, account, base64(account)]) {
    const some = marksOf([{ name: "KEY", value: secret }]);
    expect(await finds(pem, some)).toBe(true);
    expect(await finds(account, some)).toBe(true);
    expect(await finds(account.replace(line, "none"), some)).toBe(false);
    expect(await finds(pem.replace(line, "none"), some)).toBe(false);
  }
});

test("what people set beside their secrets does not stop work that has it", () => {
  for (const plain of [
    "production",
    "postgres",
    "us-east-1",
    "europe-west4",
    "build@acme.example",
    "nexus.acme.example:8443",
    "/etc/ssl/certs/acme-root.pem",
    "https://nexus.acme.example/repository/npm-group/",
    "postgresql://db.acme.example/payments?schema=public",
    "postgres://postgres:postgres@db:5432/test",
    "postgres://app:s3cr3t-pass@127.0.0.1:5432/test",
  ])
    expect(marksOf([{ name: "PLAIN", value: plain }]), plain).toEqual([]);
  for (const secret of [
    "hunter2-hunter3",
    "https://hooks.example.test/services/T01/B02/a1b2c3d4e5f6a7b8c9d0",
    "https://files.example.test/report?sig=abcdefgh",
    "/K7mDENG/bPxRfiCYEXAMPLEKEY/je7MtGbC",
    "postgres://app:s3cr3t@db.acme.example/payments",
  ])
    expect(marksOf([{ name: "SECRET", value: secret }]), secret).not.toEqual([]);
});

test("the login of an address is found without the address", async () => {
  const some = marksOf([{ name: "PIP_INDEX_URL", value: "https://ci:p%40ss-word-1@pip.test/x" }]);
  expect(await finds("password = p@ss-word-1", some)).toBe(true);
  expect(await finds("index = https://pip.test/x", some)).toBe(false);
});

test("a large file without lines takes no memory to look through", () => {
  const dir = folder();
  const file = join(dir, "disk.img");
  writeFileSync(file, "");
  truncateSync(file, 2 ** 30);
  appendFileSync(file, value);
  const { stdout } = spawnSync("sh", ["-c", `ulimit -v 300000; ${LEFT}`, "sh", "", dir], {
    input: value,
    encoding: "utf8",
  });
  expect(stdout).toBe(`${file}\0`);
});

test("short values are looked for nowhere", () => {
  expect(
    marksOf([
      { name: "CI", value: "true" },
      { name: "PORT", value: "54321" },
    ]),
  ).toEqual([]);
});
