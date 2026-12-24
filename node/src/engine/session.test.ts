import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { folder } from "../test/host.ts";
import { processHost } from "../sandbox/process.ts";
import { packSession, unpackSession } from "./session.ts";

test("a replacement conversation belongs to the same job on its next attempt", async () => {
  const sandbox = await processHost({ dir: folder(), nodeId: "test", engine: "none" }).open(
    randomUUID(),
  );
  try {
    const job = randomUUID(),
      thread = randomUUID();
    const about = { harness: "claude", job, thread };
    const archive = (await packSession(sandbox, about))!;
    expect(await unpackSession(sandbox, { ...about, thread: job }, archive)).toBe(thread);
    expect(await unpackSession(sandbox, { ...about, job: randomUUID() }, archive)).toBeNull();
    expect(await unpackSession(sandbox, { ...about, harness: "other" }, archive)).toBeNull();
  } finally {
    await sandbox.destroy();
  }
});
