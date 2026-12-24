import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http, { type Server } from "node:http";
import https from "node:https";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { afterAll, beforeEach, expect, test, vi } from "vitest";
import type { Config } from "./config.ts";
import { destination, guardedFetch } from "./auth/network.ts";
import { addressProblem, readSmall, send as askModel, urlProblem } from "./gateway/upstream.ts";
import { send as askHost, webBase } from "./hosts/http.ts";
import { reach as askLictory } from "./lictory/protocol.ts";
import { addressesOf, proxyOf } from "./outbound.ts";

// A company's network: the hub knows no names of the internet, and only the proxy gets there.
const names: Record<string, string[]> = {};
vi.mock(import("node:dns/promises"), async (original) => ({
  ...(await original()),
  lookup: vi.fn(async (name: string) => {
    if (!names[name]) throw new Error("ENOTFOUND");
    return names[name].map((address) => ({ address, family: 4 }));
  }) as never,
}));

const folder = mkdtempSync(join(tmpdir(), "outbound-"));
execFileSync(
  "openssl",
  "req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1"
    .split(" ")
    .concat("-subj", "/CN=Acme", "-addext", "subjectAltName=DNS:*.acme.test")
    .concat("-keyout", join(folder, "key"), "-out", join(folder, "cert")),
  { stdio: "ignore" },
);
const [key, cert] = [readFileSync(join(folder, "key")), readFileSync(join(folder, "cert"), "utf8")];
rmSync(folder, { recursive: true });
tls.setDefaultCACertificates([...tls.getCACertificates("default"), cert]);

const listening = async (server: Server) => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
};
const site = https.createServer({ key, cert }, (req, res) => res.end(`hello ${req.headers.host}`));
const sitePort = await listening(site);
let asked: string[] = [];
const proxy = http.createServer((req, res) => {
  asked.push(`${req.method} ${req.url}`);
  res.end("plain");
});
proxy.on("connect", (req, socket) => {
  asked.push(`${req.headers["proxy-authorization"] ?? "nobody"} ${req.url}`);
  const out = connect(sitePort, "127.0.0.1", () => {
    socket.write("HTTP/1.1 200 OK\r\n\r\n");
    out.pipe(socket).pipe(out);
  });
  out.on("error", () => socket.destroy());
  socket.on("error", () => out.destroy());
});
const address = `http://shift:pass%20word@127.0.0.1:${await listening(proxy)}`;
const who = `Basic ${Buffer.from("shift:pass word").toString("base64")}`;
afterAll(() => {
  vi.unstubAllEnvs();
  for (const server of [site, proxy]) {
    server.closeAllConnections();
    server.close();
  }
});
beforeEach(() => {
  asked = [];
  for (const name of Object.keys(names)) delete names[name];
  vi.stubEnv("HTTPS_PROXY", address);
  vi.stubEnv("HTTP_PROXY", address);
  vi.stubEnv("NO_PROXY", "inside.test, registry.test:5000");
});
const model = async (url: string, publicOnly: boolean) => {
  const answer = await askModel(
    { url, headers: {}, publicOnly },
    { method: "GET" },
    AbortSignal.timeout(5000),
  );
  return (await readSmall(answer, 100)).toString();
};
const config = (hosts?: string) => ({ SHIFT_IDENTITY_PRIVATE_HOSTS: hosts }) as Config;

test("models, code hosts, Lictory and sign-in go through the proxy, by name", async () => {
  expect(await model("https://models.acme.test/v1", false)).toBe("hello models.acme.test");
  const host = await askHost("https://git.acme.test/api");
  expect(await host.text()).toBe("hello git.acme.test");
  const lictory = await askLictory("https://lictory.acme.test/api", {});
  expect(await lictory.text()).toBe("hello lictory.acme.test");
  names["login.acme.test"] = ["1.1.1.1"];
  const issuer = await guardedFetch(config(), new URL("https://login.acme.test/keys"));
  expect(await issuer.text()).toBe("hello login.acme.test");
  expect(asked).toEqual([
    `${who} models.acme.test:443`,
    `${who} git.acme.test:443`,
    `${who} lictory.acme.test:443`,
    `${who} login.acme.test:443`,
  ]);
  expect(await model("http://models.acme.test/v1", false)).toBe("plain");
  expect(asked.at(-1)).toBe("GET http://models.acme.test/v1");
});

test("a proxy opens no address that is closed without one", async () => {
  names["metadata.acme.test"] = ["1.1.1.1", "169.254.169.254"];
  names["inner.acme.test"] = ["10.1.2.3"];
  const refused = { kind: "invalid" };
  await expect(model("https://metadata.acme.test/", false)).rejects.toMatchObject(refused);
  await expect(model("https://169.254.169.254/", false)).rejects.toMatchObject(refused);
  await expect(askHost("https://metadata.acme.test/")).rejects.toMatchObject(refused);
  await expect(askLictory("https://metadata.acme.test/", {})).rejects.toMatchObject(refused);
  await expect(model("https://inner.acme.test/", true)).rejects.toMatchObject(refused);
  // What the hub does not know could be private, so whoever may not use that has to ask.
  await expect(model("https://unknown.acme.test/", true)).rejects.toMatchObject(refused);
  for (const name of ["metadata", "inner", "unknown"])
    await expect(
      guardedFetch(config(), new URL(`https://${name}.acme.test/`)),
    ).rejects.toMatchObject({ kind: "invalid" });
  expect(asked).toEqual([]);

  const listed = config("inner.acme.test,unknown.acme.test,metadata.acme.test");
  for (const name of ["inner", "unknown"])
    expect((await guardedFetch(listed, new URL(`https://${name}.acme.test/`))).status).toBe(200);
  await expect(guardedFetch(listed, new URL("https://metadata.acme.test/"))).rejects.toMatchObject(
    refused,
  );
});

test.each([
  "169.254.169.254",
  "168.63.129.16",
  "0.0.0.0",
  "192.0.0.192",
  "[fd20:ce::254]",
  "[fd00:c1::a9fe:a9fe]",
  "[fd00:42::42]",
  "[2002:a9fe:a9fe::1]",
  "[64:ff9b:1::a9fe:a9fe]",
  "[::ffff:169.254.169.254]",
  "metadata.google.internal",
])("nothing the hub asks goes to %s", async (host) => {
  const url = `https://${host}/`;
  const refused = { kind: "invalid" };
  expect(() => webBase(url)).toThrow();
  expect(urlProblem(url, false)).not.toBeNull();
  if (host !== "metadata.google.internal")
    expect(addressProblem(host.replace(/[[\]]/g, ""), false)).not.toBeNull();
  await expect(model(url, false)).rejects.toMatchObject(refused);
  await expect(askLictory(url, {})).rejects.toThrow();
  names[host.replace(/[[\]]/g, "")] = [host.replace(/[[\]]/g, "")];
  await expect(destination(config(host.replace(/[[\]]/g, "")), new URL(url))).rejects.toMatchObject(
    refused,
  );
  expect(asked).toEqual([]);
});

test("whoever answers behind the proxy proves the name", async () => {
  await expect(model("https://models.other.test/", false)).rejects.toThrow(/other\.test/);
});

test("some addresses need no proxy", async () => {
  for (const [url, through] of [
    ["https://git.inside.test/", false],
    ["https://inside.test/", false],
    ["https://notinside.test/", true],
    ["http://localhost:11434/", false],
    ["http://[::1]/", false],
    ["https://registry.test:5000/", false],
    ["https://registry.test/", true],
  ] as const)
    expect(proxyOf(new URL(url)) !== null, url).toBe(through);
  vi.stubEnv("NO_PROXY", "*");
  expect(proxyOf(new URL("https://notinside.test/"))).toBeNull();
  vi.stubEnv("NO_PROXY", "");
  vi.stubEnv("HTTPS_PROXY", "");
  expect(proxyOf(new URL("https://notinside.test/"))).toBeNull();
  expect(await addressesOf(new URL("https://notinside.test/"))).toEqual([]);
});
