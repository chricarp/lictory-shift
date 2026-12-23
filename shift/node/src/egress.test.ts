import { once } from "node:events";
import { createServer, request, type IncomingMessage } from "node:http";
import { connect, createServer as listen, type AddressInfo } from "node:net";
import { syncBuiltinESMExports } from "node:module";
import os, { networkInterfaces } from "node:os";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Egress, HUB_ALIAS, reach, type EgressRules } from "./egress.ts";

const lookups: string[] = [];
/** Holds every answer back. */
let waitFor: Promise<void> | null = null;
const names: Record<string, string[]> = {
  "internal.example.test": ["10.1.2.3"],
  "metadata.example.test": ["169.254.169.254"],
  "mapped.example.test": ["::ffff:127.0.0.1"],
  "a.wild.example.test": ["10.1.2.3"],
};
vi.mock("node:dns/promises", () => ({
  lookup: async (name: string) => {
    lookups.push(name);
    await waitFor;
    if (!names[name]) throw new Error(`No such host: ${name}`);
    return names[name].map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  },
}));

const closing: (() => void)[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  lookups.length = 0;
  waitFor = null;
  for (const close of closing.splice(0)) close();
});
const at = (server: { address(): unknown }) => (server.address() as AddressInfo).port;

async function open(rules: Partial<EgressRules> = {}) {
  const refused: string[] = [];
  const egress = new Egress(
    { mode: "public", allow: [], project: null, hub: "https://hub.example.test", ...rules },
    (host) => refused.push(host),
  );
  const door = listen({ allowHalfOpen: true }, (socket) => egress.accept(socket)).listen(
    0,
    "127.0.0.1",
  );
  await once(door, "listening");
  closing.push(() => (egress.close(), door.close()));
  const via = (options: object) =>
    request({ host: "127.0.0.1", port: at(door), agent: false, ...options });
  return {
    egress,
    refused,
    port: at(door),
    async tunnel(to: string) {
      const asked = via({ method: "CONNECT", path: to }).end();
      const [res, socket, head] = (await once(asked, "connect")) as [
        IncomingMessage,
        ReturnType<typeof connect>,
        Buffer,
      ];
      if (head.length) socket.unshift(head);
      closing.push(() => socket.destroy());
      return { status: res.statusCode, socket };
    },
    async get(url: string, headers: Record<string, string> = {}, body?: string) {
      const asked = via({ path: url, headers, method: body === undefined ? "GET" : "POST" }).end(
        body,
      );
      const [res] = (await once(asked, "response")) as [IncomingMessage];
      let text = "";
      for await (const chunk of res) text += String(chunk);
      return { status: res.statusCode, text, headers: res.headers };
    },
  };
}
/** Something on this machine's loopback that says what it was asked. */
async function hub() {
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += String(chunk);
    res.end(JSON.stringify({ url: req.url, headers: req.headers, body }));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  closing.push(() => server.close());
  return `http://127.0.0.1:${at(server)}`;
}

describe("which addresses a job may reach", () => {
  test.each([
    ["1.1.1.1", "internet"],
    ["2606:4700::1111", "internet"],
    ["::ffff:1.1.1.1", "internet"],
    ["64:ff9b::101:101", "internet"],
    ["10.0.0.1", "own"],
    ["172.31.255.255", "own"],
    ["192.168.1.1", "own"],
    ["100.64.0.1", "own"],
    ["fd12:3456::1", "own"],
    ["::ffff:10.0.0.1", "own"],
    ["::ffff:0a00:1", "own"],
    ["64:ff9b::a00:1", "own"],
    ["127.0.0.1", "never"],
    ["0.0.0.0", "never"],
    ["::1", "never"],
    ["::", "never"],
    ["::ffff:127.0.0.1", "never"],
    ["::127.0.0.1", "never"],
    ["169.254.169.254", "never"],
    ["::ffff:a9fe:a9fe", "never"],
    ["fe80::1", "never"],
    ["fd00:ec2::254", "never"],
    ["fd20:ce::254", "never"],
    ["fd00:42::42", "never"],
    ["fd00:c1::a9fe:a9fe", "never"],
    ["100.100.100.200", "never"],
    ["168.63.129.16", "never"],
    ["224.0.0.1", "never"],
    ["255.255.255.255", "never"],
    ["2002:7f00:1::", "never"],
    ["not an address", "never"],
  ])("%s: %s", (address, kind) => expect(reach(address)).toBe(kind));

  test("this machine's own public address is not the internet", () => {
    const mine = Object.values(networkInterfaces())
      .flat()
      .filter((a) => a && !a.internal);
    for (const { address } of mine as { address: string }[])
      expect(reach(address)).not.toBe("internet");
    // Nor is what is on the same wire: other machines of the company.
    const spy = vi.spyOn(os, "networkInterfaces").mockReturnValue({
      eth0: [
        { family: "IPv4", address: "198.20.1.5", cidr: "198.20.1.5/24" },
        { family: "IPv6", address: "2a01:4f8::5", cidr: "2a01:4f8::5/64" },
      ] as os.NetworkInterfaceInfo[],
    });
    syncBuiltinESMExports();
    expect(["198.20.1.9", "2a01:4f8::9"].map(reach)).toEqual(["own", "own"]);
    expect(["198.20.2.9", "2a01:4f8:1::9"].map(reach)).toEqual(["internet", "internet"]);
    spy.mockRestore();
    syncBuiltinESMExports();
  });
});

describe("refusing", () => {
  test.each([
    "127.0.0.1:80",
    "[::1]:80",
    "2130706433:80",
    "0x7f.1:80",
    "169.254.169.254:80",
    "10.0.0.1:443",
    "internal.example.test:443",
    "metadata.example.test:80",
    "mapped.example.test:80",
  ])("CONNECT %s", async (to) => {
    const { tunnel, refused } = await open();
    expect((await tunnel(to)).status).toBe(403);
    expect(refused).toHaveLength(1);
  });

  test("a plain request is checked like a tunnel, and a host is reported once", async () => {
    const { get, refused } = await open();
    for (const path of ["a", "b"])
      expect((await get(`http://metadata.example.test/${path}`)).status).toBe(403);
    expect(refused).toEqual(["metadata.example.test:80"]);
  });

  test("a host outside a list is refused before anyone looks up its name", async () => {
    const byNode = await open({ mode: "allowlist", allow: ["registries", "*.example.org"] });
    expect((await byNode.tunnel("secret-in-a-name.example.test:443")).status).toBe(403);
    const byProject = await open({ project: ["example.org"] });
    expect((await byProject.tunnel("secret-in-a-name.example.test:443")).status).toBe(403);
    expect(lookups).toEqual([]);
  });

  test("a private host needs its whole name on the node; a wildcard or a project cannot open it", async () => {
    // Nothing listens at 10.1.2.3:1, so all that is let through ends in a failed connection.
    const seen = async (rules: Partial<EgressRules>, to = "a.wild.example.test:1") => {
      const { tunnel } = await open(rules);
      return Promise.race([
        tunnel(to).then((t) => t.status),
        new Promise((resolve) => setTimeout(resolve, 400, "let through")),
      ]);
    };
    expect(await seen({ allow: ["*.wild.example.test"] })).toBe(403);
    expect(await seen({ project: ["a.wild.example.test"] })).toBe(403);
    expect(await seen({ allow: ["a.wild.example.test"] })).not.toBe(403);
    expect(await seen({ allow: ["a.wild.example.test:2"] })).toBe(403);
    // Metadata stays closed whatever a list says.
    expect(await seen({ allow: ["metadata.example.test"] }, "metadata.example.test:1")).toBe(403);
    expect(await seen({ mode: "open" }, "metadata.example.test:1")).toBe(403);
  });
});

describe("the hub", () => {
  test("is reachable on loopback under a name of its own, in every mode, and nothing beside it is", async () => {
    const address = await hub();
    const { get, egress, tunnel } = await open({
      mode: "allowlist",
      project: [],
      hub: `${address}/gateway`,
    });
    const url = egress.hubUrl(`${address}/gateway`);
    expect(new URL(url).hostname).toBe(HUB_ALIAS);
    const answer = await get(
      `${url}/v1/messages?x=1`,
      { "proxy-authorization": "no", authorization: "key" },
      "ask",
    );
    const asked = JSON.parse(answer.text) as {
      url: string;
      headers: Record<string, string>;
      body: string;
    };
    expect(asked).toMatchObject({ url: "/gateway/v1/messages?x=1", body: "ask" });
    expect(asked.headers).toMatchObject({ host: new URL(address).host, authorization: "key" });
    expect(asked.headers["proxy-authorization"]).toBeUndefined();
    expect((await tunnel(`${HUB_ALIAS}:1`)).status).toBe(403);
    expect((await tunnel("127.0.0.1:1")).status).toBe(403);
  });

  test("a public hub keeps its address", async () => {
    const { egress } = await open();
    expect(egress.hubUrl("https://hub.example.test/gateway")).toBe(
      "https://hub.example.test/gateway",
    );
  });
});

test.each([
  ["postgres:17-alpine", ["docker.io"], true],
  ["acme/tools", ["docker.io"], true],
  ["postgres:17-alpine", ["registries"], false],
  ["ghcr.io/acme/tools:1", ["ghcr.io:443"], true],
  ["ghcr.io.evil.test/acme/tools", ["ghcr.io"], false],
  ["registry.acme.test:5000/tools@sha256:0", ["*.acme.test:5000"], true],
  ["registry.acme.test/tools", ["*.acme.test:5000"], false],
] as const)("where hosts are named, %s with %j comes: %s", (image, hosts, comes) => {
  const hub = "https://hub.example.test";
  const refuses = (rules: object) =>
    new Egress({ mode: "public", allow: [], project: null, hub, ...rules }, () => {}).refusesImage(
      image,
    );
  expect(refuses({})).toBeNull();
  // Private hosts a node lets through are no list of all that may be reached.
  expect(refuses({ allow: ["10.0.0.7"] })).toBeNull();
  expect(refuses({ mode: "allowlist", allow: hosts }) === null).toBe(comes);
  expect(refuses({ project: hosts }) === null).toBe(comes);
  expect(refuses({ mode: "allowlist", allow: ["github.com"], project: hosts })).not.toBeNull();
});

test("a tunnel carries both directions and a half-closed end", async () => {
  const address = await hub();
  const { tunnel, egress } = await open({ hub: address });
  const { status, socket } = await tunnel(`${new URL(egress.hubUrl(address)).host}`);
  expect(status).toBe(200);
  socket.end("GET /through HTTP/1.0\r\nhost: x\r\n\r\n");
  let said = "";
  for await (const chunk of socket) said += String(chunk);
  expect(said).toContain("/through");
});

test("closing ends open tunnels", async () => {
  const quiet = listen(() => {}).listen(0, "127.0.0.1");
  await once(quiet, "listening");
  closing.push(() => quiet.close());
  const { tunnel, egress } = await open({ hub: `http://127.0.0.1:${at(quiet)}` });
  const { socket } = await tunnel(`${HUB_ALIAS}:${at(quiet)}`);
  const closed = once(socket.resume(), "close");
  egress.close();
  await closed;
});

test("behind this machine's own proxy, the internet goes through it and refusals stay ours", async () => {
  const asked: string[] = [];
  const outer = createServer((req, res) => {
    asked.push(`${req.method} ${req.url} ${req.headers["proxy-authorization"]}`);
    res.end("from outside");
  }).on("connect", (req, socket) => {
    asked.push(`CONNECT ${req.url}`);
    socket.end("HTTP/1.1 200 OK\r\n\r\nhello");
  });
  outer.listen(0, "127.0.0.1");
  await once(outer, "listening");
  closing.push(() => outer.close());
  vi.stubEnv("http_proxy", `http://user:pass@127.0.0.1:${at(outer)}`);
  vi.stubEnv("https_proxy", `http://127.0.0.1:${at(outer)}`);
  vi.stubEnv("no_proxy", "");
  const { get, tunnel } = await open();
  expect((await get("http://unknown-here.example.test/x")).text).toBe("from outside");
  const { status, socket } = await tunnel("unknown-here.example.test:443");
  expect(status).toBe(200);
  let said = "";
  for await (const chunk of socket) said += String(chunk);
  expect(said).toBe("hello");
  expect((await tunnel("internal.example.test:443")).status).toBe(403);
  expect(asked).toEqual([
    `GET http://unknown-here.example.test/x Basic ${Buffer.from("user:pass").toString("base64")}`,
    "CONNECT unknown-here.example.test:443",
  ]);
});

test("an HTTPS company proxy gets TLS for both requests and tunnels", async () => {
  const starts: number[] = [];
  const outer = listen((socket) => {
    socket.once("data", (chunk) => {
      starts.push((chunk as Buffer)[0]!);
      socket.destroy();
    });
  }).listen(0, "127.0.0.1");
  await once(outer, "listening");
  closing.push(() => outer.close());
  for (const key of ["http_proxy", "https_proxy"])
    vi.stubEnv(key, `https://127.0.0.1:${at(outer)}`);
  vi.stubEnv("no_proxy", "");
  const { get, tunnel } = await open();
  expect((await get("http://unknown-here.example.test/x")).status).toBe(502);
  expect((await tunnel("unknown-here.example.test:443")).status).toBe(502);
  expect(starts).toEqual([22, 22]); // TLS handshake records.
});

test("a hub on the other side of this machine's proxy is reached through it", async () => {
  const asked: string[] = [];
  const outer = createServer(
    (req, res) => (asked.push(`${req.method} ${req.url}`), res.end("hub")),
  );
  outer.on("connect", (req, socket) => {
    asked.push(`CONNECT ${req.url}`);
    socket.end("HTTP/1.1 200 OK\r\n\r\n");
  });
  outer.listen(0, "127.0.0.1");
  await once(outer, "listening");
  closing.push(() => outer.close());
  for (const key of ["http_proxy", "https_proxy"]) vi.stubEnv(key, `http://127.0.0.1:${at(outer)}`);
  vi.stubEnv("no_proxy", "127.0.0.1");
  const { tunnel } = await open();
  expect((await tunnel("hub.example.test:443")).status).toBe(200);
  const plain = await open({ hub: "http://hub.example.test" });
  expect((await plain.get("http://hub.example.test/x")).text).toBe("hub");
  expect(asked).toEqual(["CONNECT hub.example.test:443", "GET http://hub.example.test/x"]);
  // One on this machine's loopback is not behind any proxy.
  const address = await hub();
  const near = await open({ hub: address });
  expect((await near.get(`${near.egress.hubUrl(address)}/y`)).status).toBe(200);
  expect(asked).toHaveLength(2);
});

test("an exception from this machine's proxy counts for its port, and opens no closed address", async () => {
  const asked: string[] = [];
  const outer = createServer((req, res) => (asked.push(req.url!), res.end("outer")));
  outer.listen(0, "127.0.0.1");
  await once(outer, "listening");
  closing.push(() => outer.close());
  vi.stubEnv("http_proxy", `http://127.0.0.1:${at(outer)}`);
  vi.stubEnv("no_proxy", "unknown-here.example.test:8080,metadata.example.test:8080");
  const { get } = await open();
  expect((await get("http://unknown-here.example.test/")).text).toBe("outer");
  // Directly, this machine has to know the name itself.
  expect((await get("http://unknown-here.example.test:8080/")).text).not.toBe("outer");
  expect((await get("http://metadata.example.test:8080/")).status).not.toBe(200);
  expect(asked).toEqual(["http://unknown-here.example.test/"]);
});

test("one job keeps few names waiting at a time, and asks for each once", async () => {
  const { tunnel } = await open();
  const gate = Promise.withResolvers<void>();
  waitFor = gate.promise;
  const all = Array.from({ length: 12 }, (_, i) => tunnel(`slow-${i % 6}.example.test:443`));
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(lookups).toHaveLength(2);
  gate.resolve();
  for (const { status } of await Promise.all(all)) expect(status).toBe(502);
  expect(lookups.toSorted()).toEqual(Array.from({ length: 6 }, (_, i) => `slow-${i}.example.test`));
});
