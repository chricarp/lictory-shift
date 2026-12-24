import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MOST_AGENT_FILES } from "@lictory/shift-contracts/files";
import { expect, test } from "vitest";
import { plainEnvironment } from "./environment.ts";
import { Handed } from "./handed.ts";
import { run } from "./proc.ts";
import type { Sandbox } from "./sandbox/sandbox.ts";

function agent() {
  const root = mkdtempSync(join(tmpdir(), "shift-handed-"));
  const folder = join(root, "for-people");
  mkdirSync(folder);
  let ran = 0;
  const sandbox = {
    paths: { root, tmp: root },
    run: (argv: string[], options: object) => (
      ran++,
      run(argv, { env: plainEnvironment(), ...options })
    ),
  } as unknown as Sandbox;
  const kept: string[] = [];
  const said: string[] = [];
  const handed = new Handed({
    sandbox: async () => sandbox,
    secretsIn: async (content) => (content.includes("synthetic-key") ? ["API_KEY"] : []),
    keep: async (name, content) => void kept.push(`${name} ${content}`),
    say: (message) => void said.push(message),
  });
  return { folder, kept, said, handed, ran: () => ran };
}

test("each version of a file goes to people once, without links and secrets", async () => {
  const { folder, kept, said, handed } = agent();
  writeFileSync(join(folder, "a.txt"), "one");
  writeFileSync(join(folder, "key\nClosed.txt"), "synthetic-key");
  symlinkSync("/etc/hostname", join(folder, "link"));
  await handed.collect();
  await handed.collect();
  writeFileSync(join(folder, "a.txt"), "two");
  await handed.collect();
  expect(kept).toEqual(["a.txt one", "a.txt two"]);
  expect(said).toEqual([expect.stringContaining("API_KEY")]);
  expect(said[0]).not.toContain("\n");
});

test("a folder full of files costs no more than what a job keeps", async () => {
  const { folder, kept, said, handed, ran } = agent();
  for (let i = 0; i < MOST_AGENT_FILES + 200; i++) writeFileSync(join(folder, `${i}.txt`), `${i}`);
  await handed.collect();
  await handed.collect();
  expect(kept).toHaveLength(MOST_AGENT_FILES);
  expect(said).toHaveLength(1);
  expect(ran()).toBeLessThanOrEqual(MOST_AGENT_FILES + 2);
});
