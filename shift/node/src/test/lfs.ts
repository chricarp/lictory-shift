import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { buffer, json } from "node:stream/consumers";
import { onTestFinished } from "vitest";
import type { Pointer } from "../pointer.ts";

export const pointerTo = (content: Buffer | string): Pointer & { text: string } => {
  const data = Buffer.from(content);
  const oid = createHash("sha256").update(data).digest("hex");
  return {
    oid,
    size: data.length,
    text: `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${data.length}\n`,
  };
};

/** A code host's Git LFS, with the files in a storage of its own that only its signature opens. */
export async function largeFiles() {
  const files = new Map<string, Buffer>();
  const seen: { method: string; headers: IncomingMessage["headers"] }[] = [];
  const asked: string[] = [];
  const verified: string[] = [];
  const signature = "signed-by-the-host";
  const storage = createServer(async (req, res) => {
    seen.push({ method: req.method!, headers: req.headers });
    const [, oid] = req.url!.split("/");
    if (req.url!.startsWith("/moved/"))
      return res.writeHead(302, { location: req.url!.replace("/moved", "") }).end();
    if (req.url!.endsWith("/verify")) {
      verified.push(((await json(req)) as Pointer).oid);
      return res.end("{}");
    }
    if (req.headers["x-signature"] !== signature) return res.writeHead(403).end();
    if (req.method === "GET") return res.end(files.get(oid!));
    // As object storage does: it wants the length first and takes only what matches.
    if (!req.headers["content-length"]) return res.writeHead(411).end();
    const data = await buffer(req).catch(() => null);
    if (!data || pointerTo(data).oid !== oid) return res.writeHead(400).end();
    files.set(oid, data);
    res.end();
  }).listen(0, "127.0.0.1");
  await once(storage, "listening");
  onTestFinished(() => {
    storage.closeAllConnections();
    storage.close();
  });
  const at = `http://127.0.0.1:${(storage.address() as AddressInfo).port}`;
  const header = { "x-signature": signature };
  return {
    files,
    seen,
    asked,
    verified,
    add(content: Buffer | string) {
      const pointer = pointerTo(content);
      files.set(pointer.oid, Buffer.from(content));
      return pointer;
    },
    /** For `serve`: takes the requests that are about large files. */
    answer(req: IncomingMessage, res: ServerResponse): boolean {
      if (!req.url!.endsWith(".git/info/lfs/objects/batch")) return false;
      void json(req).then((body) => {
        const { operation, objects } = body as { operation: string; objects: Pointer[] };
        asked.push(operation);
        res.writeHead(200, { "content-type": "application/vnd.git-lfs+json" }).end(
          JSON.stringify({
            objects: objects.map(({ oid, size }) => ({
              oid,
              size,
              ...(operation === "download"
                ? files.has(oid)
                  ? { actions: { download: { href: `${at}/${oid}`, header } } }
                  : { error: { code: 404, message: "Not here." } }
                : !files.has(oid) && {
                    actions: {
                      // As GitLab says it.
                      upload: {
                        href: `${at}/${oid}`,
                        header: {
                          ...header,
                          "Content-Type": "application/octet-stream",
                          "Transfer-Encoding": "chunked",
                        },
                      },
                      verify: { href: `${at}/${oid}/verify` },
                    },
                  }),
            })),
          }),
        );
      });
      return true;
    },
  };
}
