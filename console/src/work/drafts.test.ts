import { expect, test } from "vitest";
import {
  blank,
  draftFor,
  kept,
  move,
  projectOf,
  storedDrafts,
  storeDrafts,
  write,
  type Drafts,
} from "./drafts.ts";

const none: Drafts = { last: null, by: {} };
const draft = { ...blank, task: "Refund rounding", branch: "release/2" };

test("a draft follows to a project without one, and leaves behind what fits only its own", () => {
  const all = move(write(none, "a", draft), "a", "b");
  expect(draftFor(all, "b")).toEqual({ ...blank, task: "Refund rounding" });
  expect(draftFor(all, "a")).toEqual(blank);
});

test("a draft that waits in the other project is shown, and nothing is lost", () => {
  const all = move(write(write(none, "b", { ...blank, task: "Fees" }), "a", draft), "a", "b");
  expect(draftFor(all, "b").task).toBe("Fees");
  expect(draftFor(all, "a")).toEqual(draft);
  expect(all.last).toBe("b");
});

test("files belong to one draft, and are there when the dialog opens again", () => {
  const files = [new File(["x"], "payments.txt")];
  const all = move(
    write(write(none, "b", { ...blank, task: "Fees" }), "a", { ...draft, files }),
    "a",
    "b",
  );
  expect(draftFor(all, "b").files).toEqual([]);
  storeDrafts("me", all);
  expect(draftFor(storedDrafts("me"), "a").files).toEqual(files);
  const moved = move(all, "a", "c");
  expect(draftFor(moved, "c").files).toEqual(files);
  expect(draftFor(moved, "a").files).toEqual([]);
});

test("an emptied task keeps its choices while someone writes, and is not kept after that", () => {
  const all = write(write(none, "a", draft), "a", { ...draft, task: "" });
  expect(draftFor(all, "a").branch).toBe("release/2");
  expect(kept(all)).toEqual(none);
});

test("the project is the first known one, and is asked for rather than guessed", () => {
  const two = [{ id: "a" }, { id: "b" }];
  expect(projectOf([undefined, "gone", "b", "a"], two)).toBe("b");
  expect(projectOf([null, undefined], two)).toBeNull();
  expect(projectOf([], [{ id: "a" }])).toBe("a");
});
