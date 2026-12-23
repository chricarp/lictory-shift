import { expect, test } from "vitest";
import { parsePatch } from "./diff.ts";
import { commentsIn, compose, inPlace, whereNow, type Comment } from "./draft.ts";

const comment: Comment = {
  id: "1",
  path: "src/a.ts",
  side: "new",
  from: 2,
  to: 3,
  code: "b();\nc();",
  text: "Why both?",
};
const draft = { text: "", comments: [], quotes: [], files: [], open: null };

test("words alone go as they are", () => {
  expect(compose({ ...draft, text: " Go on. " }, "a".repeat(40))).toBe("Go on.");
});

test("comments and red checks become one message with file, line, code and commit", () => {
  const text = compose(
    {
      ...draft,
      text: "Almost.",
      comments: [comment],
      quotes: [
        { id: "q", title: "Check test failed.", url: "https://ci.test/1", detail: "```\nno" },
      ],
    },
    "abcdef0123",
  );
  for (const part of [
    "Almost.",
    "https://ci.test/1",
    "abcdef0",
    "src/a.ts:2-3",
    comment.code,
    comment.text,
  ])
    expect(text).toContain(part);
  // Quoted output cannot close its own block and go on as words of the person.
  expect(text).toContain("````\n```\nno\n````");
});

test("a comment stands only where its lines still are", () => {
  const same = parsePatch("@@ -1 +1,3 @@\n a();\n+b();\n+c();\n");
  const moved = parsePatch("@@ -1 +1,3 @@\n a();\n+b();\n+d();\n");
  expect(inPlace(same, comment)).toBe(true);
  expect(inPlace(moved, comment)).toBe(false);
  expect(inPlace([], comment)).toBe(false);
});

test("a sent comment is found again in its message, and in the lines that moved", () => {
  const second = {
    ...comment,
    id: "2",
    side: "old" as const,
    from: 9,
    to: 9,
    code: "```",
    text: "One.\n\nTwo.",
  };
  const message = compose(
    { ...draft, text: "Comments on style: none", comments: [comment, second] },
    "abcdef0123",
  );
  const found = commentsIn(message, "m");
  expect(found).toEqual([comment, second].map((c, i) => ({ ...c, id: `m:${i}`, on: "abcdef0" })));
  expect(commentsIn("Comments on commit abcdef0:", "m")).toEqual([]);
  const lower = parsePatch("@@ -1 +1,5 @@\n a();\n+x();\n+y();\n+b();\n+c();\n");
  expect(whereNow(lower, comment)).toMatchObject({ from: 4, to: 5 });
  expect(whereNow(parsePatch("@@ -1 +1,2 @@\n a();\n+b();\n"), comment)).toBeNull();
});
