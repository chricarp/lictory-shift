import { expect, test } from "vitest";
import { titled } from "./title.ts";

test.each([
  ["Title: Round every line\n\nChanged fee.ts.", "Round every line", "Changed fee.ts."],
  ["**Title:** `Round every line`.\nChanged fee.ts.", "Round every line", "Changed fee.ts."],
  ['Done.\n\n## Title: "Round"\n\nVerdict: fixed', "Round", "Done.\n\n\n\nVerdict: fixed"],
  ["The subtitle: is long.", null, "The subtitle: is long."],
  ["Title:\nChanged fee.ts.", null, "Title:\nChanged fee.ts."],
])("%j", (said, title, rest) => expect(titled(said)).toEqual({ title, rest }));
