import { readFileSync } from "node:fs";
import { cpus } from "node:os";
import { expect, test } from "vitest";
import { jobsOn, memoryOf, readConfig } from "./config.ts";

test("the table people buy machines by is what a machine does", () => {
  const text = readFileSync(new URL("../../docs/install.md", import.meta.url), "utf8");
  const rows = [...text.matchAll(/^\| (\d+) GB +\| (\d+) +\| (\d+) +\|/gm)].map((m) =>
    m.slice(1, 4).map(Number),
  );
  expect(rows.length).toBeGreaterThan(3);
  // A machine sold with 16 GB reports a little less.
  for (const [gb, cores, jobs] of rows) expect(jobsOn(gb! * 1000, cores!), `${gb} GB`).toBe(jobs);
});
test("jobs never get more memory together than the machine has", () => {
  for (const mb of [2000, 4000, 8000, 16_000, 64_000, 512_000])
    for (const cores of [1, 2, 4, 8, 64]) {
      const jobs = jobsOn(mb, cores);
      expect(jobs * memoryOf(mb, jobs)).toBeLessThan(mb);
    }
});
test("more jobs at once means less for each, unless a limit is set", () => {
  const read = (over: Record<string, string>) =>
    readConfig({ SHIFT_URL: "http://hub.test", ...over }).SHIFT_NODE_MEMORY_MB;
  expect(read({ SHIFT_NODE_SLOTS: "8" })).toBeLessThan(read({ SHIFT_NODE_SLOTS: "4" }));
  expect(read({ SHIFT_NODE_SLOTS: "8", SHIFT_NODE_MEMORY_MB: "3000" })).toBe(3000);
});
test("a job asks for no more cores than the machine has, which Docker refuses", () => {
  const read = (over: Record<string, string>) =>
    readConfig({ SHIFT_URL: "http://hub.test", ...over }).SHIFT_NODE_CPUS;
  expect(read({ SHIFT_NODE_CPUS: "9999" })).toBe(cpus().length);
  expect(read({ SHIFT_NODE_CPUS: "0.5" })).toBe(0.5);
  expect(read({})).toBe(Math.min(4, cpus().length));
});
