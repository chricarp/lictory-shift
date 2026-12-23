import { expect, test, vi } from "vitest";
import { patient } from "./code.ts";

const gone = new TypeError("Failed to fetch dynamically imported module: /assets/job-1.js");

test("code that cannot be fetched while the hub is away comes when it is back", async () => {
  const load = vi.fn(async () => "page");
  for (let i = 0; i < 4; i++) load.mockRejectedValueOnce(gone);
  await expect(patient(load, async () => true)()).resolves.toBe("page");
});

test("code the hub does not have any more is given up, and says which", async () => {
  await expect(
    patient(
      () => Promise.reject(gone),
      async () => false,
    )(),
  ).rejects.toBe(gone);
});
