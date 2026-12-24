import { and, eq, inArray } from "drizzle-orm";
import type { Executor } from "../db/client.ts";
import { projectSecret } from "../db/schema.ts";
import type { ProjectRow } from "./access.ts";
import { matchesPath } from "./gates.ts";
import { policyOf } from "./settings.ts";

/** What package managers and build tools take their orders from. */
const MANIFESTS = [
  // The image and its hooks.
  ".devcontainer/**",
  ".devcontainer.json",
  // JavaScript
  "**/package.json",
  "**/package-lock.json",
  "**/npm-shrinkwrap.json",
  "**/pnpm-lock.yaml",
  "**/pnpm-workspace.yaml",
  "**/.pnpmfile.*",
  "**/yarn.lock",
  "**/.yarnrc*",
  "**/.yarn/**",
  "**/.npmrc",
  "**/bun.lock*",
  "**/bunfig.toml",
  // Python
  "**/*requirements*.txt",
  "**/pyproject.toml",
  "**/setup.py",
  "**/setup.cfg",
  "**/uv.lock",
  "**/poetry.lock",
  "**/Pipfile*",
  // Ruby and PHP
  "**/Gemfile*",
  "**/*.gemspec",
  "**/.bundle/config",
  "**/composer.json",
  "**/composer.lock",
  // Go and Rust
  "**/go.mod",
  "**/go.sum",
  "**/Cargo.toml",
  "**/Cargo.lock",
  "**/build.rs",
  "**/.cargo/**",
  // Java and .NET
  "**/pom.xml",
  "**/.mvn/**",
  "**/mvnw*",
  "**/*.gradle*",
  "**/gradle/**",
  "**/gradle.*",
  "**/gradlew*",
  "**/*.csproj",
  "**/Directory.*.props",
  "**/packages.lock.json",
  "**/nuget.config",
  "**/NuGet.config",
  "**/NuGet.Config",
  // And whatever starts them
  "**/Makefile",
  "**/makefile",
  "**/justfile",
  "**/mise.toml",
];

/** Patterns of the files a setup command names, wherever it changed to before. */
const named = (command: string) =>
  command
    .split(/[\s;&|()<>"'`=]+/)
    .map((word) => word.replace(/^(?:\.{1,2}\/)+/, "").replace(/\/+$/, ""))
    .filter((word) => word && !/^(?:[-$~/]|\.+$)|:\/\//.test(word))
    .map((word) => `**/${word}`);

export const setupPaths = (command: string): string[] => [
  ...new Set([...MANIFESTS, ...named(command)]),
];

/**
 * Setup runs on the default branch with secrets the agent never gets. Whoever changes what it runs
 * gets them after all, so there a person looks first. By project; one without such secrets has none.
 */
export async function guardedSetups(
  db: Executor,
  organizationId: string,
  projects: Pick<ProjectRow, "id" | "setupCommand">[],
): Promise<Map<string, string[]>> {
  const commands = new Map(
    projects.flatMap((p) => (p.setupCommand ? [[p.id, p.setupCommand] as const] : [])),
  );
  if (!commands.size) return new Map();
  const found = await db
    .selectDistinct({ id: projectSecret.projectId })
    .from(projectSecret)
    .where(
      and(
        eq(projectSecret.organizationId, organizationId),
        inArray(projectSecret.projectId, [...commands.keys()]),
        eq(projectSecret.scope, "setup"),
      ),
    );
  return new Map(found.map(({ id }) => [id, setupPaths(commands.get(id)!)]));
}

/** Which of these files always need a person. */
export async function guardedFiles(
  db: Executor,
  p: Pick<ProjectRow, "id" | "organizationId" | "policy" | "setupCommand">,
  files: readonly { path: string; previousPath?: string | undefined }[],
): Promise<string[]> {
  const [policy, setups] = await Promise.all([
    policyOf(db, p),
    guardedSetups(db, p.organizationId, [p]),
  ]);
  const patterns = [...policy.protectedPaths, ...(setups.get(p.id) ?? [])];
  return files
    .filter(({ path, previousPath }) =>
      patterns.some((one) => matchesPath(one, path) || matchesPath(one, previousPath ?? path)),
    )
    .map((f) => f.path);
}
