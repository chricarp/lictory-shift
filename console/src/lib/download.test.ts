import { expect, test } from "vitest";
import { csv } from "./download.ts";

test("a name can neither break a row nor run as a formula", () => {
  expect(
    csv([
      ["Project", "Cost"],
      ['Pay, "new"', 1.5],
      ["=HYPERLINK(1)", null],
    ]),
  ).toBe('Project,Cost\r\n"Pay, ""new""",1.5\r\n\'=HYPERLINK(1),\r\n');
});
