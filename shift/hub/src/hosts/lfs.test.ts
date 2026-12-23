import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { buffer, json } from "node:stream/consumers";
import { afterAll, expect, test } from "vitest";
import { saveConnection } from "../domain/connections.ts";
import { startJob } from "../domain/jobs.ts";
import { claim } from "../domain/leases.ts";
import { updateProject } from "../domain/projects.ts";
import { addNode, addOrganization, openWorld } from "../test/world.ts";

const { hub, app } = await openWorld();
const token = randomUUID();
const stored = new Map<string, Buffer>();
const seen: IncomingMessage["headers"][] = [];
const at = (server: ReturnType<typeof createServer>) =>
  `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
/** The storage a host sends its users on to. */
const storage = createServer(async (req, res) => {
  seen.push(req.headers);
  const id = req.url!.slice(1);
  if (req.method === "PUT") stored.set(id, await buffer(req));
  res.end(stored.get(id));
}).listen(0, "127.0.0.1");
/** As GitLab: files at the host itself, behind the very credential that asked, with a way on. */
const host = createServer(async (req, res) => {
  if (req.url!.includes("/user/repos")) {
    const clone_url = `${at(host)}/acme/demo.git`;
    return res.end(JSON.stringify([{ full_name: "acme/demo", default_branch: "main", clone_url }]));
  }
  if (
    !Buffer.from(req.headers.authorization?.slice(6) ?? "", "base64")
      .toString()
      .endsWith(token)
  )
    return res.writeHead(401).end();
  const sha = "a".repeat(40);
  if (req.method === "GET" && req.url!.includes("/info/refs"))
    return res.end(
      `001e# service=git-upload-pack\n0000${sha} HEAD\0symref=HEAD:refs/heads/main\n${sha} refs/heads/main\n0000`,
    );
  if (req.url!.startsWith("/files/"))
    return res.writeHead(302, { location: at(storage) + req.url!.slice("/files".length) }).end();
  if (req.url === "/verify") return res.end("{}");
  const { operation, objects } = (await json(req)) as {
    operation: string;
    objects: { oid: string; size: number }[];
  };
  const header = { authorization: req.headers.authorization! };
  res.end(
    JSON.stringify({
      objects: objects.map(({ oid, size }) => ({
        oid,
        size,
        ...(operation === "download" && stored.has(oid)
          ? { actions: { download: { href: `${at(host)}/files/${oid}`, header } } }
          : operation === "upload" && !stored.has(oid)
            ? {
                actions: {
                  upload: {
                    href: `${at(storage)}/${oid}`,
                    header: {
                      "Content-Type": "application/octet-stream",
                      "Transfer-Encoding": "chunked",
                    },
                  },
                  verify: { href: `${at(host)}/verify`, header },
                },
              }
            : operation === "download" && { error: { code: 404, message: "Gone" } }),
      })),
    }),
  );
}).listen(0, "127.0.0.1");
await Promise.all([once(storage, "listening"), once(host, "listening")]);
afterAll(() => {
  for (const server of [storage, host]) {
    server.closeAllConnections();
    server.close();
  }
});

async function attempt() {
  const org = await addOrganization(hub);
  const connection = await saveConnection(hub, org.owner, {
    kind: "github",
    name: "Host",
    config: { baseUrl: at(host) },
    secret: token,
  });
  await updateProject(hub, org.owner, org.project.id, {
    name: org.project.name,
    key: org.project.key,
    defaultAgentId: org.agentId,
    repository: {
      connectionId: connection.id,
      fullName: "acme/demo",
      cloneUrl: `${at(host)}/acme/demo.git`,
    },
  });
  await startJob(hub, org.owner, { projectId: org.project.id, title: "T", task: "T" });
  const { node, credential } = await addNode(hub, org.owner, org.poolId);
  const given = (await claim(hub, node))!;
  const ticket = async (purpose: string) => {
    const res = await app.request(`/node/v1/attempts/${given.attemptId}/git-credential`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${credential}` },
      body: JSON.stringify({ leaseToken: given.leaseToken, purpose }),
    });
    const { username, password } = (await res.json()) as { username: string; password: string };
    return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
  };
  return { url: `${given.repository.cloneUrl}/info/lfs/objects`, ticket };
}
const batch = (url: string, authorization: string, operation: string, object: object) =>
  app.request(`${url}/batch`, {
    method: "POST",
    headers: { authorization },
    body: JSON.stringify({ operation, objects: [object] }),
  });

test("large files pass through the hub, and the host's credential stays in it", async () => {
  const { url, ticket } = await attempt();
  const [read, publish] = [await ticket("read"), await ticket("publish")];
  const content = Buffer.from("large ".repeat(50_000));
  const object = { oid: createHash("sha256").update(content).digest("hex"), size: content.length };

  // Reading does not allow writing, at either step.
  expect((await batch(url, read, "upload", object)).status).toBe(401);
  const put = (authorization: string, href: string) =>
    app.request(href, {
      method: "PUT",
      headers: { authorization },
      body: new Blob([content]).stream(),
      duplex: "half",
    } as RequestInit);
  expect((await put(read, `${url}/${object.oid}/${object.size}`)).status).toBe(401);

  const offer = await (await batch(url, publish, "upload", object)).text();
  expect(offer).not.toContain(Buffer.from(token).toString("base64").slice(4, 30));
  expect(offer).not.toContain(new URL(at(storage)).host);
  const { href } = JSON.parse(offer).objects[0].actions.upload;
  expect((await put(publish, href)).status).toBe(200);
  expect(stored.get(object.oid)?.equals(content)).toBe(true);
  expect(seen.at(-1)).toMatchObject({ "content-length": String(object.size) });

  const answer = await (await batch(url, read, "download", object)).text();
  expect(answer).not.toMatch(/authorization/i);
  const got = await app.request(JSON.parse(answer).objects[0].actions.download.href, {
    headers: { authorization: read },
  });
  expect(Buffer.from(await got.arrayBuffer()).equals(content)).toBe(true);
  // The way on to the storage is another server: it does not get the host's credential.
  for (const headers of seen) expect(headers.authorization).toBeUndefined();
});

test("nothing is served without a ticket, for another project, or for a name that is no object", async () => {
  const [one, two] = [await attempt(), await attempt()];
  const read = await one.ticket("read");
  const object = { oid: "a".repeat(64), size: 3 };
  expect((await batch(two.url, read, "download", object)).status).toBe(401);
  expect((await batch(one.url, "Basic bm8=", "download", object)).status).toBe(401);
  expect((await batch(one.url, read, "download", { ...object, oid: "../x" })).status).toBe(401);
  const gone = await app.request(`${one.url}/${object.oid}/3`, {
    headers: { authorization: read },
  });
  expect(gone.status).toBe(404);
});
