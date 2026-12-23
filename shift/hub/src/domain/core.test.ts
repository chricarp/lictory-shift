import { sql } from "drizzle-orm";
import { expect, onTestFinished, test, vi } from "vitest";
import { connect } from "../db/client.ts";
import { logError } from "./core.ts";

test("a database that is away is one line, whoever asked it, and no other service is taken for it", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  const { db, close } = connect("postgres://nobody@127.0.0.1:9/none");
  onTestFinished(close);
  const ask = sql`select 1`;
  for (const work of [() => db.transaction((tx) => tx.execute(ask)), () => db.execute(ask)])
    logError(await work().catch((error: unknown) => error), { path: "/jobs" });
  expect(log).toHaveBeenCalledTimes(1);
  logError(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }), {});
  expect(log).toHaveBeenCalledTimes(2);
});
