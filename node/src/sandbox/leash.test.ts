import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readConfig } from "../config.ts";
import { folder } from "../test/host.ts";
import { JobError } from "../workspace.ts";
import { containerHost } from "./container.ts";
import { expect, onTestFinished, test, vi } from "vitest";
import { Leash } from "./leash.ts";

test("a sandbox that never says it is ready is given up", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  const leash = new Leash(["sleep", "60"], { PATH: process.env.PATH! });
  onTestFinished(() => leash.drop());
  let over = false;
  leash.ready.catch(() => (over = true));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(over).toBe(false);
  await vi.advanceTimersByTimeAsync(180_000);
  await expect(leash.ready).rejects.toThrow("not ready");
});

test("a silent runtime with a project image is a machine failure too", async () => {
  const dir = folder();
  const ran = join(dir, "started");
  writeFileSync(
    join(dir, "docker"),
    `#!/bin/sh
case "$1 $2" in
  "run --interactive") touch "${ran}"; exec sleep 60 ;;
  "image inspect") echo sha256:abc ;;
  "ps --all") touch "${ran}.cleared" ;;
esac
`,
    { mode: 0o755 },
  );
  vi.stubEnv("PATH", dir + ":" + process.env.PATH);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });
  const host = containerHost({
    nodeId: "test",
    config: readConfig({ SHIFT_URL: "http://127.0.0.1:1", SHIFT_NODE_RUNTIME: "docker" }),
  });
  const opening = host.open("test", null, {
    image: { name: "ours", optional: false },
    services: [],
    say() {},
  });
  await vi.waitUntil(() => existsSync(ran), { timeout: 5000 });
  await vi.advanceTimersByTimeAsync(180_000);
  await expect(opening).rejects.not.toThrow(JobError);
  expect(existsSync(ran + ".cleared")).toBe(true);
});
