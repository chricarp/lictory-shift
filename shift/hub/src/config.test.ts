import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { readConfig } from "./config.ts";

test("a setting comes from the environment or from a file, never from both", () => {
  const folder = mkdtempSync(join(tmpdir(), "config-"));
  try {
    const file = join(folder, "key");
    writeFileSync(file, `${"ab".repeat(32)}\n`);
    const env = {
      SHIFT_URL: "https://shift.test",
      SHIFT_DATABASE_URL: "postgres://localhost/shift",
      SHIFT_SECRET: "s".repeat(40),
      SHIFT_ENCRYPTION_KEY: "",
      SHIFT_ENCRYPTION_KEY_FILE: file,
      SHIFT_METRICS_TOKEN: "",
    };
    expect(readConfig(env)).toMatchObject({ SHIFT_ENCRYPTION_KEY: "ab".repeat(32) });
    expect(readConfig(env).SHIFT_METRICS_TOKEN).toBeUndefined();
    expect(() => readConfig({ ...env, SHIFT_ENCRYPTION_KEY: "cd".repeat(32) })).toThrow(/not both/);
    expect(() => readConfig({ ...env, SHIFT_ENCRYPTION_KEY_FILE: "" })).toThrow(
      /SHIFT_ENCRYPTION_KEY/,
    );
  } finally {
    rmSync(folder, { recursive: true });
  }
});
