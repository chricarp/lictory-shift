vi.mock("../lib/queries.ts", () => ({}));
vi.mock("../ui/dialog.tsx", () => ({ Dialog: () => null }));
import { expect, test, vi } from "vitest";
import type { JobDetail } from "@lictory/shift-contracts/api";
import { takes } from "./take-along.tsx";

test("a branch to fetch where there is one, else the patch", () => {
  const job = (change: object = {}) => {
    const sha = "a".repeat(40);
    return {
      change: { branch: "b", state: "pushed", headSha: sha, publishedHeadSha: sha, ...change },
    } as JobDetail;
  };
  const origin = "https://company.test/sample/greet.git";
  expect(takes(job(), origin)).toBe("branch");
  expect(takes(job({ publishedHeadSha: null }), origin)).toBe("patch");
  expect(takes(job({ state: "none", headSha: null }), origin)).toBeNull();
  // The trial's repository is not there for the person's own computer.
  expect(takes(job(), "http://localhost:4801/sample/greet.git")).toBe("patch");
});
