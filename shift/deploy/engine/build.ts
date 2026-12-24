// Builds the image jobs run in: `node deploy/engine/build.ts [tag] [docker build arguments]`.
// Takes the engine as it was built in this checkout and leaves its sources alone.
// `node deploy/engine/build.ts --lock` writes pnpm-lock.yaml again after a dependency changed.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bundledPackages, writeContents } from "./contents.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../..");
const server = join(root, "apps/server");
if (!existsSync(join(server, "dist/bin.mjs")))
  throw new Error("Build the engine first: vp run --filter t3 build, at the root of the checkout.");

/** What the bundle loads from disk. Speech and dictation have no use in a job and stay out. */
const externals = [
  "@cursor/sdk",
  "@ff-labs/fff-node",
  "ffi-rs",
  "koffi",
  "node-pty",
  "playwright-core",
  "undici",
  "zod",
];

type Workspace = {
  overrides: Record<string, string>;
  catalog: Record<string, string>;
  patchedDependencies: Record<string, string>;
  minimumReleaseAgeExclude?: string[];
};
const { parse } = createRequire(join(server, "package.json"))("yaml") as {
  parse(text: string): Workspace;
};
const workspace = parse(readFileSync(join(root, "pnpm-workspace.yaml"), "utf8"));
const { version, dependencies } = JSON.parse(
  readFileSync(join(server, "package.json"), "utf8"),
) as {
  version: string;
  dependencies: Record<string, string>;
};
const wanted = Object.fromEntries(
  externals.map((name) => {
    // The patches fit exactly the versions the overrides name.
    const asked = dependencies[name] && (workspace.overrides[name] ?? dependencies[name]);
    const found = asked?.startsWith("catalog:") ? workspace.catalog[name] : asked;
    if (!found)
      throw new Error(`The engine no longer depends on ${name}. Update deploy/engine/build.ts.`);
    return [name, found];
  }),
);
const patches = Object.fromEntries(
  Object.entries(workspace.patchedDependencies).filter(
    ([spec]) => wanted[spec.replace(/@[^@]+$/, "")],
  ),
);

const bundled = [server, join(root, "apps/web")].flatMap((app) =>
  bundledPackages(join(app, "dist")),
);
const branded = spawnSync(process.execPath, [join(here, "brand/build.mjs")], { stdio: "inherit" });
if (branded.status !== 0) throw new Error("Could not build the workspace client.");
const context = mkdtempSync(join(tmpdir(), "shift-engine-"));
try {
  const app = join(context, "apps/server");
  mkdirSync(app, { recursive: true });
  cpSync(join(here, "brand/dist"), join(app, "dist"), {
    recursive: true,
    filter: (path) => !path.endsWith("/node_modules"),
  });
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "t3", version, type: "module" }));
  writeContents(join(app, "bundled"), bundled);
  cpSync(join(root, "LICENSE"), join(context, "LICENSE"));
  for (const path of Object.values(patches))
    cpSync(join(root, decodeURIComponent(path)), join(context, path), { force: true });
  writeFileSync(
    join(context, "package.json"),
    JSON.stringify({ name: "engine", private: true, type: "module", dependencies: wanted }),
  );
  // JSON is YAML.
  writeFileSync(
    join(context, "pnpm-workspace.yaml"),
    JSON.stringify({
      nodeLinker: "hoisted",
      allowBuilds: { koffi: false, "node-pty": true },
      patchedDependencies: patches,
      minimumReleaseAgeExclude: workspace.minimumReleaseAgeExclude ?? [],
    }),
  );
  const lock = "pnpm-lock.yaml";
  const run = (command: string, ...args: string[]) =>
    (process.exitCode = spawnSync(command, args, { cwd: context, stdio: "inherit" }).status ?? 1);
  const [tag = "lictory-shift-engine:dev", ...rest] = process.argv.slice(2);
  if (tag === "--lock") {
    if (run("pnpm", "install", "--lockfile-only") === 0)
      cpSync(join(context, lock), join(here, lock));
  } else {
    cpSync(join(here, lock), join(context, lock));
    cpSync(join(here, "Dockerfile"), join(context, "Dockerfile"));
    run("docker", "buildx", "build", "--tag", tag, ...rest, ".");
  }
} finally {
  rmSync(context, { recursive: true, force: true });
}
