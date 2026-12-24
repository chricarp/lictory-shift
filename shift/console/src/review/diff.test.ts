import type { DiffFile } from "@lictory/shift-contracts/work";
import { expect, test } from "vitest";
import {
  afterViewed,
  beside,
  fileTree,
  ignoreSpace,
  inOrder,
  markWords,
  parsePatch,
  printOf,
  startsClosed,
  unusualFile,
} from "./diff.ts";

const patch = `diff --git a/a.ts b/a.ts
index 1..2 100644
--- a/a.ts
+++ b/a.ts
@@ -1,4 +1,5 @@ export
 one
--- two
-three
+three!
+@@ four
 five
@@ -20 +21,0 @@
-gone
\\ No newline at end of file
`;
const file = (path: string, over: Partial<DiffFile> = {}): DiffFile => ({
  path,
  status: "modified",
  additions: 1,
  deletions: 1,
  patch: null,
  ...over,
});

test("reads numbers and signs, also of content that looks like git's own headers", () => {
  const [first, second] = parsePatch(patch);
  expect(first!.header).toBe("export");
  expect(first!.lines.map((l) => [l.kind, l.old, l.new, l.text])).toEqual([
    ["context", 1, 1, "one"],
    ["del", 2, null, "-- two"],
    ["del", 3, null, "three"],
    ["add", null, 2, "three!"],
    ["add", null, 3, "@@ four"],
    ["context", 4, 4, "five"],
  ]);
  expect(second!.lines).toEqual([{ kind: "del", old: 20, new: null, text: "gone" }]);
});

test("a file that became a link has two patches, and both are shown", () => {
  const twice = patch + "diff --git a/a.ts b/a.ts\nnew file mode 120000\n@@ -0,0 +1 @@\n+target\n";
  expect(parsePatch(twice)).toHaveLength(3);
});

test("white space alone is no change, and moves no line number", () => {
  const spaced = parsePatch(
    "@@ -1,3 +1,3 @@\n-if (a) {\n-  b();\n-}\n+if (a) {\n+    b();\n+    c();\n@@ -9 +9 @@\n-x = 1\n+x  =  1\n",
  );
  const [only, ...rest] = ignoreSpace(spaced);
  expect(rest).toEqual([]);
  expect(only!.lines.map((l) => [l.kind, l.old, l.new, l.text])).toEqual([
    ["context", 1, 1, "if (a) {"],
    ["context", 2, 2, "    b();"],
    ["del", 3, null, "}"],
    ["add", null, 3, "    c();"],
  ]);
});

test("marks the part of a line that changed, and nothing in lines that share little", () => {
  const [hunk] = markWords(
    parsePatch("@@ -1,2 +1,2 @@\n-refund(payment)\n-alpha\n+refund(payment, amount)\n+zzz\n"),
  );
  expect(hunk!.lines.map((l) => l.mark)).toEqual([undefined, undefined, [14, 22], undefined]);
});

test("puts old beside new", () => {
  const [hunk] = parsePatch("@@ -1,2 +1 @@\n-a\n-b\n+c\n");
  expect(beside(hunk!.lines).map(([l, r]) => [l?.old ?? null, r?.new ?? null])).toEqual([
    [1, 1],
    [2, null],
  ]);
});

test("the tree joins lonely folders and gives the order of the files", () => {
  const tree = fileTree([file("z.ts"), file("src/a/b/two.ts"), file("src/a/b/one.ts")]);
  expect(tree.folders.map((f) => f.name)).toEqual(["src/a/b"]);
  expect(inOrder(tree).map((f) => f.path)).toEqual(["src/a/b/one.ts", "src/a/b/two.ts", "z.ts"]);
});

test("names what a reviewer looks at first, and closes what nobody reads", () => {
  expect(unusualFile(file("src/pay.ts"))).toBeNull();
  expect(unusualFile(file(".github/workflows/ci.yml"))).toBe("Pipeline");
  expect(unusualFile(file("test/pay.test.ts", { status: "deleted" }))).toBe("Test deleted");
  expect(startsClosed(file("pnpm-lock.yaml"))).toBe(true);
  expect(startsClosed(file("src/pay.ts", { additions: 600 }))).toBe(true);
  expect(startsClosed(file("src/pay.ts"))).toBe(false);
});

test("a viewed mark is about one version of the change", () => {
  expect(printOf(file("a", { patch: "1" }))).not.toBe(printOf(file("a", { patch: "2" })));
});

test("viewed moves to the next file or stays on the last one", () => {
  expect(afterViewed(0, 2)).toBe(1);
  expect(afterViewed(1, 2)).toBe(1);
  expect(afterViewed(-1, 1)).toBe(0);
});
