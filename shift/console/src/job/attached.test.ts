import { MOST_FILES } from "@lictory/shift-contracts/api";
import { expect, test, vi } from "vitest";
import { forLater, picked, withFiles } from "./attached.ts";

const file = (name: string, text = "x") => new File([text], name);

test("the files of a picker outlive its clearing", () => {
  // As in a browser: the list belongs to the field and goes when the field is emptied.
  let chosen = [file("shot.png"), file("spec.txt")];
  const input = {
    get files() {
      return { [Symbol.iterator]: () => chosen[Symbol.iterator]() } as FileList;
    },
    get value() {
      return "";
    },
    set value(_: string) {
      chosen = [];
    },
  };
  expect(picked(input).map((f) => f.name)).toEqual(["shot.png", "spec.txt"]);
  expect([...input.files]).toEqual([]);
});

test("what cannot go along is named", () => {
  const say = vi.fn();
  const given = Array.from({ length: MOST_FILES + 1 }, (_, i) => file(`${i}.txt`));
  const now = withFiles({ files: [] }, [file("empty.txt", ""), ...given], say);
  expect(now.files).toHaveLength(MOST_FILES);
  expect(say.mock.lastCall![0]).toMatch(new RegExp(`empty\\.txt.*${MOST_FILES}\\.txt`));
});

test("after a reload a draft still knows what was attached, until it is there again", () => {
  const draft = forLater({ files: [file("a.txt"), file("b.txt")] });
  expect(JSON.parse(JSON.stringify(draft))).toEqual({ files: [], missing: ["a.txt", "b.txt"] });
  expect(withFiles(draft, [file("a.txt")]).missing).toEqual(["b.txt"]);
});
