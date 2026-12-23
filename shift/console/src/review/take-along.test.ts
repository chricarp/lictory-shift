vi.mock("../lib/queries.ts", () => ({}));
vi.mock("../ui/dialog.tsx", () => ({ Dialog: () => null }));
import { expect, test, vi } from "vitest";
import type { JobDetail } from "@lictory/shift-contracts/api";
import { canCheckOut } from "./take-along.tsx";

test("the trial repository has no origin on the user's computer", () => {
  const job = {
    change: { branch: "change", state: "pushed", publishedHeadSha: "a".repeat(40) },
  } as JobDetail;
  expect(canCheckOut(job, "http://localhost:4801/sample/greet.git")).toBe(false);
  expect(canCheckOut(job, "https://company.test/sample/greet.git")).toBe(true);
});
