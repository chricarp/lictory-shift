import type { DiffFile } from "@lictory/shift-contracts/work";

// A file's patch as the lines a person reads. Git's own headers are left out: the file list says it.

export type Side = "old" | "new";
export type Line = {
  kind: "context" | "add" | "del";
  /** Line numbers in the old and the new file. */
  old: number | null;
  new: number | null;
  text: string;
  /** What changed within the line, when it has a counterpart: from and to, in characters. */
  mark?: readonly [number, number];
};
export type Hunk = { header: string; lines: readonly Line[] };
export type Pair = readonly [left: Line | null, right: Line | null];

const range = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/;

export function parsePatch(patch: string): Hunk[] {
  const hunks: { header: string; lines: Line[] }[] = [];
  let lines: Line[] | null = null;
  let [old, now] = [0, 0];
  for (const row of patch.replace(/\n$/, "").split("\n")) {
    const at = range.exec(row);
    // Inside a hunk each line begins with a sign, so content never looks like a header.
    if (at) {
      lines = [];
      hunks.push({ header: at[3]!, lines });
      [old, now] = [Number(at[1]), Number(at[2])];
    } else if (row.startsWith("diff --git ")) lines = null;
    else if (!lines) continue;
    else if (row[0] === "+") lines.push({ kind: "add", old: null, new: now++, text: row.slice(1) });
    else if (row[0] === "-") lines.push({ kind: "del", old: old++, new: null, text: row.slice(1) });
    else if (row[0] !== "\\")
      lines.push({ kind: "context", old: old++, new: now++, text: row.slice(1) });
  }
  return hunks;
}

const squeeze = (text: string) => text.replace(/\s+/g, "");
/** Pairs beyond this cost more than they tell. */
const BLOCK = 400;

/** The longest run of equal lines, by index. */
function common(a: readonly string[], b: readonly string[]): [number, number][] {
  const n = b.length + 1;
  const best = new Uint16Array((a.length + 1) * n);
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      best[i * n + j] =
        a[i] === b[j]
          ? best[(i + 1) * n + j + 1]! + 1
          : Math.max(best[(i + 1) * n + j]!, best[i * n + j + 1]!);
  const pairs: [number, number][] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length;)
    if (a[i] === b[j]) pairs.push([i++, j++]);
    else if (best[(i + 1) * n + j]! >= best[i * n + j + 1]!) i++;
    else j++;
  return pairs;
}

/** Where two versions of a line differ. Nothing when they share too little to be the same line. */
function marks(a: string, b: string): readonly [Line["mark"], Line["mark"]] {
  const short = Math.min(a.length, b.length);
  let start = 0;
  while (start < short && a[start] === b[start]) start++;
  let end = 0;
  while (end < short - start && a.at(-1 - end) === b.at(-1 - end)) end++;
  const same = a.slice(0, start).trim().length + a.slice(a.length - end).trim().length;
  return same * 3 < Math.max(a.trim().length, b.trim().length)
    ? [undefined, undefined]
    : [
        [start, a.length - end],
        [start, b.length - end],
      ];
}

/** Splits into what stayed and blocks of removed and added lines. */
function blocks(lines: readonly Line[]) {
  const found: { context?: Line; del: Line[]; add: Line[] }[] = [];
  let open: { del: Line[]; add: Line[] } | null = null;
  for (const line of lines) {
    if (line.kind === "context") {
      found.push({ context: line, del: [], add: [] });
      open = null;
    } else {
      // A removal after an addition begins another block.
      if (!open || (line.kind === "del" && open.add.length))
        found.push((open = { del: [], add: [] }));
      open[line.kind].push(line);
    }
  }
  return found;
}

/** Hides changes of white space alone, and drops the hunks that held nothing else. */
export function ignoreSpace(hunks: readonly Hunk[]): Hunk[] {
  return hunks.flatMap((hunk) => {
    const lines = blocks(hunk.lines).flatMap(({ context, del, add }): Line[] => {
      if (context) return [context];
      if (!del.length || !add.length || del.length > BLOCK || add.length > BLOCK)
        return [...del, ...add];
      const out: Line[] = [];
      let [i, j] = [0, 0];
      const pairs = common(
        del.map((l) => squeeze(l.text)),
        add.map((l) => squeeze(l.text)),
      );
      for (const [di, ai] of [...pairs, [del.length, add.length] as const]) {
        out.push(...del.slice(i, di), ...add.slice(j, ai));
        if (di < del.length)
          out.push({ kind: "context", old: del[di]!.old, new: add[ai]!.new, text: add[ai]!.text });
        [i, j] = [di + 1, ai + 1];
      }
      return out;
    });
    return lines.some((l) => l.kind !== "context") ? [{ ...hunk, lines }] : [];
  });
}

/** Marks what changed within lines that have a counterpart. */
export function markWords(hunks: readonly Hunk[]): Hunk[] {
  return hunks.map((hunk) => ({
    ...hunk,
    lines: blocks(hunk.lines).flatMap(({ context, del, add }) => {
      if (context) return [context];
      if (del.length !== add.length || del.length > BLOCK) return [...del, ...add];
      const pairs = del.map((d, i) => marks(d.text, add[i]!.text));
      const marked = (line: Line, mark: Line["mark"]) =>
        mark && mark[1] > mark[0] ? { ...line, mark } : line;
      return [
        ...del.map((l, i) => marked(l, pairs[i]![0])),
        ...add.map((l, i) => marked(l, pairs[i]![1])),
      ];
    }),
  }));
}

/** Old beside new, for the wide view. */
export const beside = (lines: readonly Line[]): Pair[] =>
  blocks(lines).flatMap(({ context, del, add }): Pair[] =>
    context
      ? [[context, context]]
      : Array.from({ length: Math.max(del.length, add.length) }, (_, i) => [
          del[i] ?? null,
          add[i] ?? null,
        ]),
  );

// ------------------------------------------------------------------ files
/** The last file keeps focus on its heading when its lines go away. */
export const afterViewed = (at: number, count: number) => Math.min(count - 1, Math.max(0, at) + 1);

/** A person reads what made these, not what it wrote. */
const generated =
  /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|composer\.lock|Cargo\.lock|Gemfile\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|go\.sum|flake\.lock|packages\.lock\.json)$|(?:^|\/)(?:dist|vendor|node_modules|__snapshots__|__generated__)\/|\.(?:min\.(?:js|css)|map|snap|pb\.go|g\.dart|designer\.cs)$|(?:_pb2(?:_grpc)?\.py|_generated\.\w+|\.generated\.\w+|\.gen\.\w+)$/i;
export const isGenerated = (path: string) => generated.test(path);
const LARGE = 500;
/** Closed until someone opens it. */
export const startsClosed = (file: DiffFile) =>
  file.additions + file.deletions > LARGE || isGenerated(file.path);

const unusual: readonly [RegExp, string][] = [
  [
    /(?:^|\/)(?:\.github\/workflows|\.circleci|\.buildkite)\/|(?:^|\/)(?:\.gitlab-ci\.yml|Jenkinsfile|azure-pipelines\.yml)$/,
    "Pipeline",
  ],
  [
    /(?:^|\/)(?:Dockerfile[^/]*|(?:docker-)?compose[^/]*\.ya?ml)$|\.(?:tf|tfvars)$|(?:^|\/)(?:helm|charts|k8s|terraform)\//i,
    "Deployment",
  ],
  [/(?:^|\/)(?:migrations?|drizzle)\/|(?:^|\/)schema\.(?:prisma|sql)$/i, "Database"],
  [
    /(?:^|\/)(?:package\.json|pyproject\.toml|requirements[^/]*\.txt|Cargo\.toml|go\.mod|Gemfile|pom\.xml|build\.gradle(?:\.kts)?|composer\.json)$/,
    "Dependencies",
  ],
  [/(?:^|\/)(?:\.env[^/]*|[^/]*\.(?:pem|key|p12|pfx)|id_[a-z0-9]+)$/i, "Secrets"],
  [
    /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI)\.md$|(?:^|\/)\.(?:claude|codex|cursor)\//,
    "Agent instructions",
  ],
];
const test =
  /(?:^|\/)(?:tests?|spec|__tests__)\/|[._-](?:test|spec)s?\.\w+$|(?:^|\/)test_[^/]+\.py$/i;
/** Why a reviewer looks at this file first, or null. */
export function unusualFile(file: DiffFile): string | null {
  if (test.test(file.path) && (file.status === "deleted" || file.deletions > file.additions + 10))
    return file.status === "deleted" ? "Test deleted" : "Tests removed";
  return unusual.find(([pattern]) => pattern.test(file.path))?.[1] ?? null;
}

export type Folder = {
  name: string;
  path: string;
  folders: readonly Folder[];
  files: readonly DiffFile[];
};
/** Folders first. A folder with one folder and nothing else is one row. */
export function fileTree(files: readonly DiffFile[]): Folder {
  type Open = { folders: Map<string, Open>; files: DiffFile[] };
  const top: Open = { folders: new Map(), files: [] };
  for (const file of files) {
    let at = top;
    for (const name of file.path.split("/").slice(0, -1)) {
      if (!at.folders.has(name)) at.folders.set(name, { folders: new Map(), files: [] });
      at = at.folders.get(name)!;
    }
    at.files.push(file);
  }
  const byName = (a: { path: string }, b: { path: string }) =>
    a.path.localeCompare(b.path, "en", { numeric: true });
  const close = (open: Open, name: string, path: string): Folder => {
    const [only] = open.folders;
    if (only && open.folders.size === 1 && !open.files.length && path)
      return close(only[1], `${name}/${only[0]}`, `${path}/${only[0]}`);
    return {
      name,
      path,
      folders: [...open.folders]
        .map(([n, inner]) => close(inner, n, path ? `${path}/${n}` : n))
        .toSorted(byName),
      files: open.files.toSorted(byName),
    };
  };
  return close(top, "", "");
}
/** The files in the order the tree shows them. */
export const inOrder = (folder: Folder): DiffFile[] => [
  ...folder.folders.flatMap(inOrder),
  ...folder.files,
];

/** Changes when the file's change does, so that a new version is not marked as viewed. */
export function printOf({ path, status, additions, deletions, patch }: DiffFile): string {
  let h = 0x811c9dc5;
  const all = `${path}\0${status}\0${additions}\0${deletions}\0${patch ?? ""}`;
  for (let i = 0; i < all.length; i++) h = Math.imul(h ^ all.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}
