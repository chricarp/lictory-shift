import { expect, test } from "vitest";
import { visibleText, webLink } from "../lib/format.ts";
import type { RequestView } from "@lictory/shift-contracts/api";
import { details, offersJob, once } from "./request-card.tsx";
test("what is asked is said once, and the whole of it", () => {
  const ask = (fields: Partial<RequestView>) =>
    details({
      kind: "permission",
      title: "npm test",
      detail: null,
      action: null,
      ...fields,
    } as never);
  const action = (request: string) => ({ kind: "command", request });
  expect(ask({ action: action("npm test") })).toEqual({ reason: null, code: null });
  const both = { action: action("npm test\nrm -rf x"), detail: "Not in the allowlist" };
  expect(ask(both)).toEqual({ reason: "Not in the allowlist", code: "npm test\nrm -rf x" });
  // An older node repeats the action as its reason.
  const old = { action: { command: "npm test", cwd: "/x" }, detail: "npm test" };
  expect(ask(old)).toMatchObject({ reason: null, code: expect.stringContaining("/x") });
});
test("permission labels never authorize a persistent or unrecognized decision", () => {
  const options = ["acceptAlways", "acceptForSession", "decline", "other"].map((id) => ({
    id,
    label: "Allow once",
  }));
  expect(once(options)).toBeUndefined();
  expect(once([...options, { id: "accept", label: "OK" }])).toBe("accept");
  expect(once([])).toBeNull();
  expect(offersJob(options)).toBeFalsy();
  const offer = (label: string) => offersJob([{ id: "acceptForSession", label }]);
  expect(offer("Allow npm test this session")).toBe("npm test");
  expect(offer("Allow every bash request this session")).toBeFalsy();
  expect(offer("Allow npm test, * this session")).toBeFalsy();
  expect(offersJob([{ id: "acceptAlways", label: "Allow for this job" }])).toBeFalsy();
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
