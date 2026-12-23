import { expect, test } from "vitest";
import { inspect } from "./machine.ts";
import { processHost } from "./sandbox/process.ts";
import { engine, folder } from "./test/host.ts";

test("a machine does not start with an engine this version cannot change", async () => {
  const look = (file: string) =>
    inspect(processHost({ dir: folder(), nodeId: "n", engine: file }), [process.execPath, file]);
  expect((await look(engine())).engineVersion).toBe("1.0.0");
  await expect(look(engine(folder(), false))).rejects.toThrow("does not fit");
});
