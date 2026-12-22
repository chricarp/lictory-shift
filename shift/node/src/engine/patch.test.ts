import { expect, test } from "vitest";
import { readPatch } from "./patch.ts";

const lineCounts = (text: string) =>
  readPatch(text)?.map(({ path, additions, deletions }) => ({ path, additions, deletions })) ??
  null;
const patch = (...lines: string[]) => `${lines.join("\n")}\n`;

test("each file of a patch counts its own lines", () => {
  const text = patch(
    "diff --git a/new.ts b/new.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/new.ts",
    "@@ -0,0 +1,2 @@",
    "+one",
    "+two",
    "\\ No newline at end of file",
    "diff --git a/gone.ts b/gone.ts",
    "--- a/gone.ts",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-one",
  );
  expect(lineCounts(text)).toEqual([
    { path: "new.ts", additions: 2, deletions: 0 },
    { path: "gone.ts", additions: 0, deletions: 1 },
  ]);
});

test("a file's hunks are kept as they are", () => {
  const first = ["@@ -1 +1 @@", "-a", "+b", "\\ No newline at end of file"];
  const second = ["@@ -9,2 +9 @@ fn()", " x", "-y"];
  const text = patch("--- a/a.ts", "+++ b/a.ts", ...first, ...second);
  expect(readPatch(text)?.[0]?.hunks).toBe(patch(...first, ...second));
});

test("a changed line that looks like a header is a line", () => {
  const text = patch("--- a/q.sql", "+++ b/q.sql", "@@ -1,2 +1,2 @@", "--- old", "+++ new", " x");
  expect(lineCounts(text)).toEqual([{ path: "q.sql", additions: 1, deletions: 1 }]);
});

test("hunks without a file header count, words and a cut patch do not", () => {
  expect(lineCounts("@@ -1 +1 @@\n-a\n+b\n")).toEqual([{ path: null, additions: 1, deletions: 1 }]);
  expect(lineCounts("The file was updated.")).toBeNull();
  expect(lineCounts("")).toBeNull();
  expect(lineCounts("@@ -1,9 +1,9 @@\n-a\n+b")).toBeNull();
  expect(lineCounts("@@ -1 +1 @@\n-a\n+b\n… output truncated for transport")).toBeNull();
});
