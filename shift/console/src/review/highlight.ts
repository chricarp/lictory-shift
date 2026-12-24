import type { HLJSApi, LanguageFn } from "highlight.js";
import { useEffect, useState } from "react";
import type { Hunk, Line } from "./diff.ts";

/** Text and the kind of thing it is, or null for plain text. */
export type Token = readonly [text: string, kind: string | null];
export type Tokens = ReadonlyMap<Line, readonly Token[]>;

type Load = () => Promise<{ default: LanguageFn }>;
const typescript: Load = () => import("highlight.js/lib/languages/typescript");
const cpp: Load = () => import("highlight.js/lib/languages/cpp");
const xml: Load = () => import("highlight.js/lib/languages/xml");
const css: Load = () => import("highlight.js/lib/languages/css");
const bash: Load = () => import("highlight.js/lib/languages/bash");
const ini: Load = () => import("highlight.js/lib/languages/ini");
const yaml: Load = () => import("highlight.js/lib/languages/yaml");
const ruby: Load = () => import("highlight.js/lib/languages/ruby");
const kotlin: Load = () => import("highlight.js/lib/languages/kotlin");
/** By extension, or by the whole name of a file without one. */
const languages: Record<string, readonly [string, Load]> = {
  ts: ["typescript", typescript],
  tsx: ["typescript", typescript],
  mts: ["typescript", typescript],
  cts: ["typescript", typescript],
  js: ["typescript", typescript],
  jsx: ["typescript", typescript],
  mjs: ["typescript", typescript],
  cjs: ["typescript", typescript],
  json: ["json", () => import("highlight.js/lib/languages/json")],
  py: ["python", () => import("highlight.js/lib/languages/python")],
  go: ["go", () => import("highlight.js/lib/languages/go")],
  rs: ["rust", () => import("highlight.js/lib/languages/rust")],
  java: ["java", () => import("highlight.js/lib/languages/java")],
  kt: ["kotlin", kotlin],
  kts: ["kotlin", kotlin],
  swift: ["swift", () => import("highlight.js/lib/languages/swift")],
  cs: ["csharp", () => import("highlight.js/lib/languages/csharp")],
  c: ["cpp", cpp],
  h: ["cpp", cpp],
  cc: ["cpp", cpp],
  cpp: ["cpp", cpp],
  hpp: ["cpp", cpp],
  rb: ["ruby", ruby],
  gemfile: ["ruby", ruby],
  php: ["php", () => import("highlight.js/lib/languages/php")],
  sql: ["sql", () => import("highlight.js/lib/languages/sql")],
  sh: ["bash", bash],
  bash: ["bash", bash],
  zsh: ["bash", bash],
  html: ["xml", xml],
  xml: ["xml", xml],
  svg: ["xml", xml],
  vue: ["xml", xml],
  svelte: ["xml", xml],
  css: ["css", css],
  scss: ["css", css],
  yml: ["yaml", yaml],
  yaml: ["yaml", yaml],
  toml: ["ini", ini],
  ini: ["ini", ini],
  md: ["markdown", () => import("highlight.js/lib/languages/markdown")],
  dockerfile: ["dockerfile", () => import("highlight.js/lib/languages/dockerfile")],
  makefile: ["makefile", () => import("highlight.js/lib/languages/makefile")],
};
const languageOf = (path: string) =>
  languages[path.toLowerCase().split("/").at(-1)!.split(".").at(-1)!];

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#x27": "'" };
/** Reads the highlighter's own markup into lines of tokens. No HTML of it reaches the page. */
export function readTokens(html: string): Token[][] {
  const lines: Token[][] = [[]];
  const open: string[] = [];
  for (const [part] of html.matchAll(/<span class="[^"]*">|<\/span>|[^<]+/g)) {
    if (part === "</span>") open.pop();
    else if (part[0] === "<") open.push(/hljs-([\w-]+)/.exec(part)?.[1] ?? "");
    else
      part
        .replace(/&(amp|lt|gt|quot|#x27);/g, (_, name: string) => entities[name]!)
        .split("\n")
        .forEach((text, i) => {
          if (i) lines.push([]);
          if (text) lines.at(-1)!.push([text, open.at(-1) || null]);
        });
  }
  return lines;
}

let core: Promise<HLJSApi> | undefined;
const MOST = 300_000;
async function highlight(path: string, hunks: readonly Hunk[]): Promise<Tokens | null> {
  const language = languageOf(path);
  if (!language) return null;
  const [name, load] = language;
  const [hljs, { default: grammar }] = await Promise.all([
    (core ??= import("highlight.js/lib/core").then((m) => m.default)),
    load(),
  ]);
  if (!hljs.getLanguage(name)) hljs.registerLanguage(name, grammar);
  const found = new Map<Line, readonly Token[]>();
  let room = MOST;
  // Both versions on their own: together they are no program in any language.
  for (const { lines } of hunks)
    for (const kind of ["del", "add"] as const) {
      const side = lines.filter((l) => l.kind === "context" || l.kind === kind);
      if (!side.some((l) => l.kind === kind) && kind === "del") continue;
      const text = side.map((l) => l.text).join("\n");
      if ((room -= text.length) < 0) return found;
      const tokens = readTokens(
        hljs.highlight(text, { language: name, ignoreIllegals: true }).value,
      );
      side.forEach((line, i) => found.set(line, tokens[i]!));
    }
  return found;
}

/** A file that scrolls away and comes back is not colored again. */
const known = new WeakMap<readonly Hunk[], Tokens>();
/** Colors arrive after the text, never instead of it. */
export function useTokens(path: string, hunks: readonly Hunk[]): Tokens | null {
  const [, arrived] = useState(0);
  useEffect(() => {
    if (known.has(hunks)) return;
    let left = false;
    // Files that only fly past while someone scrolls are not worth the work.
    const timer = setTimeout(
      () =>
        highlight(path, hunks).then(
          (tokens) => {
            if (!tokens) return;
            known.set(hunks, tokens);
            if (!left) arrived((n) => n + 1);
          },
          () => {},
        ),
      80,
    );
    return () => {
      left = true;
      clearTimeout(timer);
    };
  }, [path, hunks]);
  return known.get(hunks) ?? null;
}
