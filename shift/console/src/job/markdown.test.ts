import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { Markdown, safeHref } from "./markdown.tsx";

const html = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }));

test("only web and mail addresses can be followed", () => {
  for (const bad of [
    "javascript:alert(1)",
    " JaVaScRiPt:alert(1)",
    "java\nscript:alert(1)",
    "data:text/html,x",
    "vbscript:x",
    "file:///etc/passwd",
    "/settings",
    "//evil.example.test",
  ])
    expect(safeHref(bad), bad).toBeNull();
  expect(safeHref("https://example.test/a")).toBe("https://example.test/a");
});
test("what an agent writes cannot become markup, load anything or leave its message", () => {
  const out = html(
    [
      "<script>alert(1)</script>",
      "",
      '<img src="https://evil.example.test/x.png" onerror="alert(1)">',
      "",
      "text <b onclick=alert(1)>bold</b> ![pixel](https://evil.example.test/p.png)",
      "",
      "[click](javascript:alert(1)) [ok](https://example.test)",
      "",
      "```html\n<iframe src=x>\n```",
      "",
      "| <svg/onload=alert(1)> |\n| --- |\n| <style>*{display:none}</style> |",
    ].join("\n"),
  );
  expect(out).not.toMatch(/<(script|img|iframe|b|style)\b/);
  expect(out).not.toMatch(/<svg[^>]*onload/);
  expect(out).not.toMatch(/href="(?!https:\/\/)/);
  expect([...out.matchAll(/<a [^>]*>/g)].every(([a]) => a.includes("noopener"))).toBe(true);
});
test("an image of the job is shown, and any other file stays a link", () => {
  const image = "/api/v1/jobs/job_1/files/fil_1";
  expect(html(`[page.png](${image})`)).toContain(`<img src="${image}"`);
  for (const name of ["page.svg", "page.html", "notes.txt"])
    expect(html(`[${name}](${image})`)).not.toContain("<img");
  expect(html("[page.png](https://evil.example.test/page.png)")).not.toContain("<img");
});
test("text that is only half there renders while it streams", () => {
  const whole =
    "# Title\n\n- [x] one\n- `two`\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n```ts\nconst a = 1;\n```\n[x](https://e.test)";
  for (let i = 0; i <= whole.length; i++) expect(() => html(whole.slice(0, i))).not.toThrow();
});

test("oversized messages fall back to readable text without parsing links", () => {
  const out = html("[open](https://example.test/)" + "x".repeat(90000));
  expect(out).not.toContain("<a ");
  expect(out).toContain("x".repeat(90000));
});
