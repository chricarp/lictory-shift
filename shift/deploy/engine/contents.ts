// What a bundler folded into a program is in no node_modules any more, so nobody who scans the image finds it.
import { existsSync, globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

type Package = { name: string; version: string; license?: string };

/**
 * The packages whose code is in a bundle, from the source maps beside it. The engine copies its web client
 * into the server's, where the maps' paths lead nowhere. It is read where it was built.
 */
export function bundledPackages(dist: string): Package[] {
  const folders = new Set<string>();
  for (const map of globSync("**/*.map", { cwd: dist, exclude: ["client/**"] })) {
    const { sources } = JSON.parse(readFileSync(join(dist, map), "utf8")) as { sources: string[] };
    for (const source of sources) {
      const folder = /^.*\/node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/.exec(source ?? "")?.[0];
      if (folder) folders.add(resolve(dist, dirname(map), folder));
    }
  }
  const found = new Map<string, Package>();
  for (const folder of folders) {
    const file = join(folder, "package.json");
    if (!existsSync(file))
      throw new Error(`${file} is gone since ${dist} was built. Build it again.`);
    const { name, version, license } = JSON.parse(readFileSync(file, "utf8")) as Package;
    found.set(`${name}@${version}`, { name, version, license });
  }
  if (!found.size) throw new Error(`${dist} has no source maps that say what is in it.`);
  return [...found.values()];
}

/** Says so where scanners look: a package.json for each. */
export function writeContents(folder: string, packages: Package[]) {
  for (const found of packages) {
    const own = join(folder, `${found.name}@${found.version}`);
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, "package.json"), JSON.stringify(found));
  }
}
