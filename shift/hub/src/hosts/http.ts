import { stripVTControlCharacters } from "node:util";
import { createHash } from "node:crypto";
import { lookup } from "node:dns";
import { Agent, fetch, type RequestInit, type Response } from "undici";
import { z } from "zod";
import { ShiftError } from "../domain/core.ts";
import { addressesOf, closed, closedUrl, proxyAgent, proxyOf } from "../outbound.ts";

const badAddress = () =>
  new ShiftError(
    "invalid",
    "Use the code host’s HTTPS address, without credentials or a metadata endpoint.",
  );
export function webBase(value: string) {
  const url = URL.parse(value);
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  )
    throw badAddress();
  if (closedUrl(url)) throw badAddress();
  return url.href.replace(/\/+$/, "");
}
// Validate at connection time, including on reconnect. No second DNS lookup after validation.
const direct = new Agent({
  connect: {
    autoSelectFamily: false,
    lookup(name, _, callback) {
      lookup(name, (error, address, family) => {
        if (error || closed(address)) callback(error ?? badAddress(), "", 0);
        else callback(null, address, family);
      });
    },
  },
});
/** What the hub looks up itself is checked, also when a proxy connects. */
async function dispatcherFor(address: string) {
  const url = new URL(address);
  webBase(url.origin);
  const proxy = proxyOf(url);
  if (!proxy) return direct;
  if ((await addressesOf(url)).some(closed)) throw badAddress();
  return proxyAgent.fetch(proxy);
}
export class HostError extends ShiftError {
  readonly status: number;
  /** Seconds the host asked us to stay away. */
  readonly retryAfter: number;
  constructor(status = 0, retryAfter = 0) {
    super(
      "unavailable",
      status === 401 || status === 403
        ? "Code host denied access. Check the connection and repository permissions."
        : status === 404
          ? "Repository or resource unavailable. Check its address and installation."
          : status === 409 || status === 405 || status === 422
            ? "Code host refused the change. Check the head, branch protection and merge queue."
            : status === 429
              ? "Code host rate limit reached. Shift tries again when it is lifted."
              : status
                ? "Code host returned HTTP " + status + ". Check the host and retry."
                : "Could not reach the code host. Check the address and retry.",
    );
    this.status = status;
    this.retryAfter = retryAfter;
  }
}
/** GitHub answers 403, not 429, to most requests over a limit. That is a wait, not a refusal. */
async function refusal(response: Response) {
  const { status, headers } = response;
  const text = status === 403 ? await boundedText(response, 100000).catch(() => "") : "";
  const spent = headers.get("x-ratelimit-remaining") === "0";
  await response.body?.cancel().catch(() => {});
  if (
    status !== 429 &&
    !(status === 403 && (headers.has("retry-after") || spent || /rate limit/i.test(text)))
  )
    return new HostError(status);
  return overLimit(headers);
}
function overLimit(headers: Response["headers"]) {
  const spent = headers.get("x-ratelimit-remaining") === "0";
  const reset = Number(headers.get("x-ratelimit-reset")) - Date.now() / 1000;
  const seconds = Number(headers.get("retry-after")) || (spent && reset) || 60;
  return new HostError(429, Math.ceil(Math.min(3600, Math.max(1, seconds))));
}
/** GraphQL says 200 also over its limit. */
const limited = z.object({
  errors: z.array(z.object({ type: z.string().optional(), message: z.string().optional() })),
});
export async function send(url: string, options: RequestInit = {}) {
  const dispatcher = await dispatcherFor(url);
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(20000),
      ...options,
      dispatcher,
      redirect: "manual",
    });
    if (!response.ok && response.status !== 304) throw await refusal(response);
    return response;
  } catch (error) {
    throw error instanceof HostError ? error : new HostError();
  }
}
/** Like `send` for a file: storage may answer with the address of another server, which gets no headers. */
export async function download(url: string, options: RequestInit): Promise<Response> {
  let [address, headers] = [url, options.headers];
  for (let hops = 0; ; hops++) {
    const dispatcher = await dispatcherFor(address);
    const { signal } = options;
    const response = await fetch(address, {
      ...(signal && { signal }),
      ...(headers && { headers }),
      dispatcher,
      redirect: "manual",
    }).catch(() => {
      throw new HostError();
    });
    if (response.ok) return response;
    const next =
      response.status >= 300 && response.status < 400 && response.headers.get("location");
    if (!next || hops === 3) throw await refusal(response);
    await response.body?.cancel();
    const to = new URL(next, address);
    if (to.origin !== new URL(address).origin) headers = undefined;
    address = to.href;
  }
}
export const invalidResponse = () =>
  new ShiftError(
    "unavailable",
    "Incomplete response from the code host. Check the API version and retry.",
  );
export function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) throw invalidResponse();
  return result.data;
}
export async function boundedText(res: Awaited<ReturnType<typeof send>>, limit = 16000000) {
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    if (res.body)
      for await (const chunk of res.body) {
        length += chunk.byteLength;
        if (length > limit) throw invalidResponse();
        chunks.push(Buffer.from(chunk));
      }
    return Buffer.concat(chunks).toString();
  } catch {
    throw invalidResponse();
  }
}
/**
 * What hosts answered last, by credential and address. Each is asked again with its ETag, so it is
 * never stale, and GitHub does not count "not modified" against the hourly limit.
 */
const remembered = new Map<string, { etag: string; text: string; link: string }>();
/** Room for the ten answers of each of several hundred open pull requests. */
const MAX_REMEMBERED = 40_000_000;
const MAX_REMEMBERED_ONE = 100_000;
let size = 0;
function forget(key: string) {
  size -= remembered.get(key)?.text.length ?? 0;
  remembered.delete(key);
}

export function client(base: string, headers: Record<string, string>) {
  const credential = JSON.stringify(headers);
  async function request<T>(path: string, schema: z.ZodType<T>, method = "GET", body?: unknown) {
    const key = createHash("sha256").update(`${credential}\n${base}${path}`).digest("base64");
    const before = method === "GET" ? remembered.get(key) : undefined;
    const res = await send(base + path, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...headers,
        ...(before && { "If-None-Match": before.etag }),
      },
      body: JSON.stringify(body),
    });
    const same = res.status === 304 && before;
    const answer = await boundedText(res);
    if (res.status === 304 && !same) throw invalidResponse();
    const text = same ? same.text : answer;
    const next = same ? same.link : (res.headers.get("link") ?? "");
    const etag = res.headers.get("etag") ?? (same ? same.etag : null);
    forget(key);
    if (method === "GET" && etag && text.length <= MAX_REMEMBERED_ONE) {
      remembered.set(key, { etag, text, link: next });
      size += text.length;
      while (size > MAX_REMEMBERED) forget(remembered.keys().next().value!);
    }
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      throw invalidResponse();
    }
    if (
      path.endsWith("/graphql") &&
      limited
        .safeParse(data)
        .data?.errors.some((e) => e.type === "RATE_LIMITED" || /rate limit/i.test(e.message ?? ""))
    )
      throw overLimit(res.headers);
    return {
      value: parse(schema, data),
      more: /rel="next"/.test(next) || !!res.headers.get("x-next-page"),
    };
  }
  async function pages<T>(path: string, schema: z.ZodType<T[]>, limit = 100) {
    const items: T[] = [];
    for (let page = 1; page <= limit; page++) {
      const { value, more } = await request(
        path + (path.includes("?") ? "&" : "?") + "per_page=100&page=" + page,
        schema,
      );
      items.push(...value);
      if (!more) return items;
    }
    throw invalidResponse();
  }
  return {
    api: async <T>(...args: [string, z.ZodType<T>, string?, unknown?]) =>
      (await request(...args)).value,
    pages,
    async log(path: string) {
      const res = await download(base + path, { headers, signal: AbortSignal.timeout(20000) });
      let tail = "",
        size = 0;
      const decoder = new TextDecoder();
      if (res.body)
        for await (const part of res.body) {
          size += part.byteLength;
          if (size > 32_000_000) return null;
          tail = (tail + decoder.decode(part, { stream: true })).slice(-64000);
        }
      return redact(tail + decoder.decode());
    },
  };
}
export type Client = ReturnType<typeof client>;
export const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const link = z.url({ protocol: /^https?$/ }).max(2048);
/** Shown only. An odd one never hides the check or review it belongs to. */
export const optionalLink = link
  .transform((value) => {
    const url = new URL(value);
    if (url.username || url.password) return null;
    url.search = "";
    return url.href;
  })
  .nullish()
  .catch(null);
export const encode = encodeURIComponent;
export const excerpt = (s?: string | null) => (s ? redact(s).slice(0, 2000) || null : null);

// Host output is untrusted. Keep a useful tail even when dependency installation was noisy.
export function redact(text: string) {
  return stripVTControlCharacters(text)
    .replaceAll("\0", "")
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g,
      "[redacted]",
    )
    .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
    .replace(/(https?:\/\/[^\s?]+)\?\S+/gi, "$1?[redacted]")
    .replace(
      /(?:Bearer|Basic)\s+\S+|(?:gh[pousr]_|github_pat_|glpat-|glrt-|sk-|xox[baprs]-|AKIA)[\w.-]{6,}/gi,
      "[redacted]",
    )
    .replace(
      /(\b(?:[\w-]*(?:secret|password|passwd|token|api[_-]?key|authorization|credential|cookie)[\w-]*)["']?\s*[:=]\s*).*/gi,
      "$1[redacted]",
    );
}
/** What an agent wrote, in a text people read on the host: no command, and nobody is called by it. */
export const quoted = (text: string) =>
  redact(text)
    .replace(/@(?=[\w-])/g, "@\u200b")
    .replace(/^/gm, "> ");
export async function optionalDetail<T>(read: () => Promise<T>) {
  try {
    return await read();
  } catch (error) {
    if (error instanceof HostError && [403, 404, 410].includes(error.status)) return null;
    throw error;
  }
}
