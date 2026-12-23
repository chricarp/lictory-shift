import type { BodyInit } from "undici";
import { z } from "zod";
import { boundedText, download, parse, send } from "./http.ts";

const TYPE = "application/vnd.git-lfs+json";
const oid = z.string().regex(/^[0-9a-f]{64}$/);
const pointer = z.object({ oid, size: z.number().int().nonnegative() });
const asked = z.object({
  operation: z.enum(["download", "upload"]),
  objects: z.array(pointer).min(1).max(100),
});
const action = z.object({
  href: z.url({ protocol: /^https?$/ }),
  header: z
    .record(z.string(), z.string())
    .default({})
    // GitLab names "Transfer-Encoding: chunked". How the bytes travel is up to who sends them.
    .transform((all) =>
      Object.fromEntries(
        Object.entries(all).filter(
          ([name]) => !/^(?:transfer-encoding|content-length)$/i.test(name),
        ),
      ),
    ),
});
const answer = z.object({
  objects: z.array(
    pointer.extend({
      actions: z.object({ download: action, upload: action, verify: action }).partial().nullish(),
      error: z.object({ code: z.number(), message: z.string() }).nullish(),
    }),
  ),
});
type Asked = z.infer<typeof asked>;
export type LfsRequest = { purpose: "read" | "publish"; base: string } & (
  | { kind: "batch"; asked: Asked }
  | { kind: "object"; object: z.infer<typeof pointer> }
);

/** Null: this is not about large files. Reads the body of a batch, so call it for known callers only. */
export async function readLfs(req: Request): Promise<LfsRequest | null> {
  const [, base, rest] = new URL(req.url).pathname.match(/^(.*\/info\/lfs\/objects)\/(.+)$/) ?? [];
  if (!base) return null;
  if (rest === "batch" && req.method === "POST") {
    let text = "";
    for await (const chunk of req.body ?? []) {
      text += Buffer.from(chunk).toString("latin1");
      if (text.length > 100_000) return null;
    }
    let body: Asked;
    try {
      body = asked.parse(JSON.parse(text));
    } catch {
      return null;
    }
    const purpose = body.operation === "upload" ? "publish" : "read";
    return { kind: "batch", base, purpose, asked: body };
  }
  const [id, size] = rest!.split("/");
  const object = pointer.safeParse({ oid: id, size: Number(size) });
  if (!object.success || (req.method !== "GET" && req.method !== "PUT")) return null;
  return {
    kind: "object",
    base,
    purpose: req.method === "PUT" ? "publish" : "read",
    object: object.data,
  };
}

/**
 * Large files of a repository. The host's answers name its storage with a credential of ours, so they
 * stop here: the node gets addresses of this hub, and each asks the host again when it is used.
 */
export async function serveLfs(
  hubUrl: string,
  remote: { url: string; authorization?: string | undefined },
  lfs: LfsRequest,
  req: Request,
): Promise<Response> {
  const ask = async ({ operation, objects }: Asked) =>
    parse(
      answer,
      JSON.parse(
        await boundedText(
          await send(`${remote.url}/info/lfs/objects/batch`, {
            method: "POST",
            headers: {
              Accept: TYPE,
              "Content-Type": TYPE,
              ...(remote.authorization && { authorization: remote.authorization }),
            },
            body: JSON.stringify({ operation, objects, transfers: ["basic"], hash_algo: "sha256" }),
          }),
        ),
      ),
    ).objects;
  if (lfs.kind === "batch") {
    const name = lfs.asked.operation;
    const objects = (await ask(lfs.asked)).map((o) => ({
      oid: o.oid,
      size: o.size,
      ...(o.error && { error: o.error }),
      ...(o.actions?.[name] && {
        actions: {
          [name]: { href: `${hubUrl.replace(/\/+$/, "")}${lfs.base}/${o.oid}/${o.size}` },
        },
      }),
    }));
    return Response.json({ transfer: "basic", objects }, { headers: { "Content-Type": TYPE } });
  }

  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(3600_000)]);
  const { object, purpose } = lfs;
  const [found] = await ask({
    operation: purpose === "publish" ? "upload" : "download",
    objects: [object],
  });
  if (found?.oid !== object.oid || found.error) return new Response(null, { status: 404 });
  const { actions } = found;
  if (purpose === "read") {
    if (!actions?.download) return new Response(null, { status: 404 });
    const res = await download(actions.download.href, { headers: actions.download.header, signal });
    return new Response(res.body as ReadableStream, {
      headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" },
    });
  }
  // The host has it since the node asked.
  if (!actions?.upload) return new Response(null, { status: 200 });
  const stored = await send(actions.upload.href, {
    method: "PUT",
    headers: {
      "Content-Type": "application/octet-stream",
      ...actions.upload.header,
      "Content-Length": String(object.size),
    },
    body: req.body as BodyInit,
    duplex: "half",
    signal,
  });
  await stored.body?.cancel();
  if (actions.verify) {
    const checked = await send(actions.verify.href, {
      method: "POST",
      headers: { Accept: TYPE, "Content-Type": TYPE, ...actions.verify.header },
      body: JSON.stringify(object),
    });
    await checked.body?.cancel();
  }
  return new Response(null, { status: 200 });
}
