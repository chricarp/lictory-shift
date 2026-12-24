import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { agentPackages, type CodingTool } from "@lictory/shift-contracts";

export const integrityOf = (text: string) =>
  "sha512-" + createHash("sha512").update(text).digest("base64");
type Published = { days?: number; deprecated?: string; parts?: string[] };

/** An npm registry that knows what a test publishes. Every package is a list of versions by age. */
export async function openRegistry() {
  const packages = new Map<
    string,
    { tags: Record<string, string>; versions: Map<string, object> }
  >();
  const times = new Map<string, Record<string, string>>();
  let status = 200;
  const asked: string[] = [];
  const server = createServer((request, response) => {
    const path = decodeURIComponent(request.url!.slice(1));
    asked.push(path);
    const [, name, version] = /^((?:@[^/]+\/)?[^/]+)(?:\/(.+))?$/.exec(path) ?? [];
    const found = packages.get(name ?? "");
    const body = version
      ? found?.versions.get(version)
      : found && {
          "dist-tags": found.tags,
          time: times.get(name!),
          versions: Object.fromEntries(found.versions),
        };
    response.statusCode = status !== 200 ? status : body ? 200 : 404;
    response.end(JSON.stringify(body ?? {}));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const add = (name: string, version: string, manifest: object, days: number) => {
    if (!packages.has(name)) packages.set(name, { tags: {}, versions: new Map() });
    packages.get(name)!.versions.set(version, {
      name,
      version,
      dist: { integrity: integrityOf(name + version) },
      ...manifest,
    });
    times.set(name, {
      ...times.get(name),
      [version]: new Date(Date.now() - days * 86_400_000).toISOString(),
    });
  };
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    asked,
    publish(
      tool: CodingTool,
      version: string,
      { days = 10, deprecated, parts = [] }: Published = {},
    ) {
      const { name } = agentPackages[tool];
      for (const part of parts) add(`${name}-${part}`, version, {}, days);
      add(
        name,
        version,
        {
          ...(deprecated && { deprecated }),
          optionalDependencies: Object.fromEntries(parts.map((p) => [`${name}-${p}`, version])),
        },
        days,
      );
    },
    tag(tool: CodingTool, tag: string, version: string) {
      packages.get(agentPackages[tool].name)!.tags[tag] = version;
    },
    answer(code: number) {
      status = code;
    },
    close: () => new Promise((done) => server.close(done)),
  };
}
