import { expect, test } from "vitest";
import { visibleText, webLink } from "../lib/format.ts";
import { once } from "./request-card.tsx";
test("permission labels never authorize a persistent or unrecognized decision", () => {
  const options = ["acceptAlways", "acceptForSession", "decline", "other"].map((id) => ({
    id,
    label: "Allow once",
  }));
  expect(once(options)).toBeUndefined();
  expect(once([...options, { id: "accept", label: "OK" }])).toBe("accept");
  expect(once([])).toBeNull();
});
test("identifiers expose hidden controls and preserve ordinary scripts", () => {
  const clean = "నమస్కారం 日本語 مرحبا\n";
  expect(visibleText(clean)).toBe(clean);
  for (const ch of ["\u202e", "\u2066", "\u200b", "\u00ad", "\u001b", "\r"]) {
    const value = visibleText("a" + ch + "b");
    expect(value).not.toContain(ch);
    expect(value).not.toBe("ab");
  }
  expect(webLink("data:text/html,test")).toBeNull();
  expect(webLink("https://lookalike.test@elsewhere.test/")).toBeNull();
});
