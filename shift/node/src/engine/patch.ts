export type FilePatch = {
  path: string | null;
  additions: number;
  deletions: number;
  hunks: string;
};

const range = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const name = (header: string) => {
  const path = header.slice(4).split("\t")[0]!;
  return path === "/dev/null" || path.startsWith('"') ? null : path.replace(/^[ab]\//, "");
};

/** What a patch changes in each file. Null: this is no patch, or not all of it is here. */
export function readPatch(patch: string): FilePatch[] | null {
  const files: FilePatch[] = [];
  const lines = patch.split("\n");
  let file: FilePatch | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("… output truncated")) return null;
    if (line.startsWith("diff --git ")) file = null;
    else if (line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) {
      file = { path: name(lines[++i]!) ?? name(line), additions: 0, deletions: 0, hunks: "" };
      files.push(file);
    }
    const hunk = range.exec(lines[i]!);
    if (!hunk) continue;
    if (!file) files.push((file = { path: null, additions: 0, deletions: 0, hunks: "" }));
    const start = i;
    // The header says how long the hunk is, so a changed line that looks like a header stays a line.
    let before = Number(hunk[1] ?? 1);
    let after = Number(hunk[2] ?? 1);
    while (before > 0 || after > 0) {
      const next = lines[++i];
      if (next === undefined) return null;
      if (next.startsWith("+")) {
        file.additions++;
        after--;
      } else if (next.startsWith("-")) {
        file.deletions++;
        before--;
      } else if (next === "" || next.startsWith(" ")) {
        before--;
        after--;
      } else if (!next.startsWith("\\")) return null;
    }
    if (lines[i + 1]?.startsWith("\\")) i++;
    file.hunks += `${lines.slice(start, i + 1).join("\n")}\n`;
  }
  return files.length ? files : null;
}
