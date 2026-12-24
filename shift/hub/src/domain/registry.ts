import {
  agentPackages,
  agentRelease,
  agentVersion,
  compareVersions,
  type CodingTool,
} from "@lictory/shift-contracts";
import { fetch } from "undici";
import type { KnownRelease } from "../db/schema.ts";
import { certificateProblem, closedUrl, direct, proxyAgent, proxyOf } from "../outbound.ts";
import { ShiftError } from "./core.ts";

// What an npm registry says about the coding agents. The hub asks nothing else there and downloads no
// package: machines do that.

const LIMIT = 64 * 1024 * 1024;
const STALE_MS = 60_000;
/** `releases`: all that are meant for everybody, the newest first. */
export type Listing = { newest: string | null; stable: string | null; releases: KnownRelease[] };

const host = (url: URL) => url.host;
async function read(registry: string, path: string): Promise<Record<string, unknown>> {
  const url = new URL(registry.replace(/\/+$/, "") + "/" + path);
  if (closedUrl(url)) throw new ShiftError("invalid", `The hub never connects to ${host(url)}.`);
  const proxy = proxyOf(url);
  const said = (text: string) => new ShiftError("unavailable", `${host(url)} ${text}`);
  try {
    const response = await fetch(url, {
      dispatcher: proxy ? proxyAgent.fetch(proxy) : direct,
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw said(
        response.status === 401 || response.status === 403
          ? "asks for a sign-in. The hub needs a registry it can read without one."
          : `answered ${response.status}.`,
      );
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body!) {
      size += chunk.byteLength;
      if (size > LIMIT) throw said("sent too much.");
      chunks.push(chunk);
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object") throw new SyntaxError();
    return value as Record<string, unknown>;
  } catch (error) {
    if (error instanceof ShiftError) throw error;
    if (error instanceof SyntaxError) throw said("is no npm registry.");
    throw said(certificateProblem(error) ?? "does not answer.");
  }
}

type Manifest = {
  deprecated?: unknown;
  dist?: { integrity?: unknown };
  optionalDependencies?: Record<string, string>;
};
export function listing(found: Record<string, unknown>): Listing {
  const tags = (found["dist-tags"] ?? {}) as Record<string, unknown>;
  const times = (found.time ?? {}) as Record<string, unknown>;
  const regular = (v: unknown) => agentVersion.safeParse(v).data ?? null;
  const all = Object.entries((found.versions ?? {}) as Record<string, Manifest>)
    .flatMap(([version, { deprecated, dist }]) => {
      const release = agentRelease.omit({ parts: true }).safeParse({
        version,
        integrity: dist?.integrity,
        publishedAt: times[version],
      });
      return release.success && !deprecated ? [release.data] : [];
    })
    .toSorted((a, b) => compareVersions(b.version, a.version));
  const latest = regular(tags.latest);
  const stable = regular(tags.stable);
  const open = all.filter((r) => !latest || compareVersions(r.version, latest) <= 0);
  return {
    newest: open[0]?.version ?? null,
    stable: open.some((r) => r.version === stable) ? stable : null,
    releases: open,
  };
}

const asked = new Map<string, { at: number; found: Promise<Listing> }>();
/** A package's versions. Several organizations that ask within a minute share one answer. */
export function listVersions(registry: string, tool: CodingTool): Promise<Listing> {
  const path = agentPackages[tool].name.replace("/", "%2f");
  const key = registry + " " + path;
  const now = Date.now();
  for (const [k, { at }] of asked) if (now - at > STALE_MS) asked.delete(k);
  let answer = asked.get(key);
  if (!answer) {
    answer = { at: now, found: read(registry, path).then(listing) };
    asked.set(key, answer);
    answer.found.catch(() => asked.delete(key));
  }
  return answer.found;
}

/** One version with everything a machine checks before it installs it. */
export async function readVersion(
  registry: string,
  tool: CodingTool,
  version: string,
): Promise<Omit<KnownRelease, "publishedAt"> & { parts: NonNullable<KnownRelease["parts"]> }> {
  const { name } = agentPackages[tool];
  const integrityOf = async (name: string, version: string) => {
    const found: Manifest = await read(registry, `${name.replace("/", "%2f")}/${version}`);
    return { found, integrity: String(found.dist?.integrity) };
  };
  const { found, integrity } = await integrityOf(name, version);
  const parts = await Promise.all(
    Object.entries(found.optionalDependencies ?? {}).flatMap(([part, spec]) => {
      // An alias names another package or version: `npm:@openai/codex@1.2.3-linux-x64`.
      const [, alias, exact] = /^(?:npm:(.+)@)?(\d+\.\d+\.\d+[-+.\w]*)$/.exec(spec) ?? [];
      return exact && /linux/.test(part + exact)
        ? [integrityOf(alias ?? part, exact).then((r) => ({ name: part, integrity: r.integrity }))]
        : [];
    }),
  );
  const release = agentRelease.omit({ publishedAt: true }).safeParse({ version, integrity, parts });
  if (!release.success)
    throw new ShiftError("unavailable", `The registry does not list ${name}@${version} in full.`);
  return release.data;
}
