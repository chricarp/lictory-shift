import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { State } from "./state.ts";
import { folder } from "./test/host.ts";

test("admission uses the smaller of the node and volume filesystems", async () => {
  const state = new State(folder());
  const host = {
    isolation: "container" as const,
    probe: async () => ({ code: 0, stdout: "/dev/test 2048 1024 1024 50% /shift", stderr: "" }),
  };
  expect(await state.freeDiskMb(host)).toBe(1);
  expect(await state.freeDiskMb()).toBeGreaterThan(1);
  // One that cannot be measured is not full.
  await state.measure({ probe: () => Promise.reject(new Error("Docker is away.")) });
  expect(state.unmeasured).toBe("Docker is away.");
  expect(await state.freeDiskMb(host)).toBeGreaterThan(1);
});

test("one folder holds one node, and a killed node's lock holds nobody back", async () => {
  const dir = folder();
  const lock = join(dir, "node.pid");
  const code = `const { State } = await import(${JSON.stringify(new URL("state.ts", import.meta.url).href)}); await new State(${JSON.stringify(dir)}).open(); console.log("open"); setInterval(() => {}, 1e3)`;
  const other = spawn(process.execPath, ["--input-type=module", "-e", code], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  onTestFinished(() => void other.kill("SIGKILL"));
  await once(other.stdout, "data");
  await expect(new State(dir).open()).rejects.toThrow(String(other.pid));
  other.kill("SIGKILL");
  await once(other, "exit");
  const owner = new State(dir);
  await owner.open();
  await owner.close();
  // Its number may belong to another program by now.
  writeFileSync(lock, JSON.stringify({ pid: 1, start: "long ago" }));
  await owner.open();
  expect(JSON.parse(readFileSync(lock, "utf8")).pid).toBe(process.pid);
  await owner.close();
});

test("the node's credential is readable by its user only, and leases survive a restart", async () => {
  const dir = folder();
  const state = new State(dir);
  await state.open();
  onTestFinished(() => state.close());
  await state.saveIdentity({ url: "http://hub", nodeId: "n", credential: "c" });
  expect(statSync(join(dir, "node.json")).mode & 0o777).toBe(0o600);
  await state.saveLease({ attemptId: "a", leaseToken: "t" });
  await state.saveLease({ attemptId: "b", leaseToken: "t" });
  await state.dropLease("a");
  writeFileSync(join(dir, "leases", "torn.json"), '{"attem');
  expect(await new State(dir).leases()).toEqual([{ attemptId: "b", leaseToken: "t" }]);
});

test("only one supervisor takes over after a crash during lock creation", async () => {
  const dir = folder();
  writeFileSync(join(dir, "node.pid"), "");
  const contenders = [new State(dir), new State(dir)];
  const results = await Promise.allSettled(contenders.map((s) => s.open()));
  try {
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    await expect(new State(dir).open()).rejects.toThrow();
  } finally {
    for (const [i, result] of results.entries())
      if (result.status === "fulfilled") await contenders[i]!.close();
  }
});
