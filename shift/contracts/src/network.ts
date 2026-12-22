import { z } from "zod";

/** Word for the package registries below, in any list of hosts. */
export const REGISTRIES = "registries";
export const registries = [
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "pypi.org",
  "files.pythonhosted.org",
  "crates.io",
  "index.crates.io",
  "static.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
  "rubygems.org",
  "index.rubygems.org",
  "repo.maven.apache.org",
  "repo1.maven.org",
  "plugins.gradle.org",
  "plugins-artifacts.gradle.org",
  "services.gradle.org",
  "api.nuget.org",
  "packagist.org",
  "repo.packagist.org",
] as const;

/** `example.com`, `*.example.com` for everything below it, `10.2.0.7`, each with `:port` if only that one is meant. */
export const hostRule = z
  .string()
  .trim()
  .toLowerCase()
  .max(260)
  .regex(
    /^(?:registries|(?:\*\.)?[a-z0-9_](?:[a-z0-9_.-]*[a-z0-9_])?(?::\d{1,5})?|\[[0-9a-f:.]+\](?::\d{1,5})?)$/,
    "Use a host such as example.com, *.example.com or example.com:8443, or the word registries.",
  );

/** Whether a rule names this host. `exact`: by its own name, not through a wildcard. */
export function matchHost(
  rules: readonly string[],
  host: string,
  port: number,
): "exact" | "wildcard" | null {
  let found: "wildcard" | null = null;
  for (const rule of rules) {
    if (rule === REGISTRIES) {
      if ((registries as readonly string[]).includes(host)) found = "wildcard";
      continue;
    }
    const at = rule.match(/^(.*?)(?::(\d+))?$/s)!;
    const bare = rule.startsWith("[") ? rule.match(/^\[(.*)\](?::(\d+))?$/)! : at;
    if (bare[2] && Number(bare[2]) !== port) continue;
    const name = bare[1]!;
    if (name === host) return "exact";
    if (name.startsWith("*.") && host.endsWith(name.slice(1))) found = "wildcard";
  }
  return found;
}
