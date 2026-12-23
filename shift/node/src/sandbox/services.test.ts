import { expect, test } from "vitest";
import { startServices } from "./services.ts";
import type { Sandbox } from "./sandbox.ts";

test("a slow service cannot create a container after another one failed and cleanup ran", async () => {
  const pull = Promise.withResolvers<void>();
  const started: string[] = [];
  const services = ["slow", "broken"].map((image) => ({
    image,
    label: image,
    port: 9,
    environment: {},
    user: null,
  }));
  const result = startServices(
    {
      sandbox: {} as Sandbox,
      job: "job",
      held: [],
      labels: [],
      refresh: async (image) => {
        if (image === "slow") return pull.promise;
        throw new Error("pull failed");
      },
      run: async (args) => {
        started.push(args.at(-1)!);
        return { code: 1, stdout: "", stderr: "gone" };
      },
    },
    services,
  ).catch(() => started.push("cleanup"));
  await new Promise((resolve) => setImmediate(resolve));
  pull.resolve();
  await result;
  await new Promise((resolve) => setImmediate(resolve));
  expect(started.at(-1)).toBe("cleanup");
});
