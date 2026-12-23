import { expect, test } from "vitest";
import { Failure } from "../lib/api.ts";
import { act, clearFailures, items } from "./toast.tsx";

test("back online, only what may have happened is still said", async () => {
  await act(() => Promise.reject(new Failure("offline", "Not reached.")));
  await act(() => Promise.reject(new Failure("offline", "It may have happened.", true)));
  expect(items.get()).toHaveLength(2);
  clearFailures();
  expect(items.get().map((i) => i.text)).toEqual(["It may have happened."]);
});
