import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { readConfig } from "./config.ts";
import type { SandboxHost } from "./sandbox/sandbox.ts";
import { folder } from "./test/host.ts";
import { Installation } from "./update.ts";

test("a version that works lets go of the ones before its predecessor, and of images only they used", async () => {
  const dir = folder();
  for (const [version, image] of [
    ["1", "engine:old"],
    ["2", "engine:shared"],
    ["3", "engine:previous"],
    ["4", "engine:shared"],
  ]) {
    mkdirSync(join(dir, "versions", version!), { recursive: true });
    writeFileSync(
      join(dir, "versions", version!, "release.json"),
      JSON.stringify({ version, image }),
    );
  }
  mkdirSync(join(dir, "versions/5.new"));
  symlinkSync("versions/4", join(dir, "current"));
  symlinkSync("versions/3", join(dir, "previous"));
  const gone: string[] = [];
  const host = { discard: async (image: string) => void gone.push(image) } as SandboxHost;
  await new Installation(dir, readConfig({ SHIFT_URL: "http://hub" })).works(host);
  expect(gone).toEqual(["engine:old"]);
  expect(["1", "2", "3", "4", "5.new"].map((v) => existsSync(join(dir, "versions", v)))).toEqual([
    false,
    false,
    true,
    true,
    false,
  ]);
});
