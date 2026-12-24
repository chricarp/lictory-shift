import postgres from "postgres";
import { expect, test } from "vitest";
import { openWorld } from "../test/world.ts";

const { url, sql } = await openWorld();

test("a cut connection drops buffered writes and a new transaction can commit", async () => {
  const closed = Promise.withResolvers<void>();
  const options = {
    onclose: () => closed.resolve(),
    max: 1,
    max_pipeline: 1,
    backoff: () => 0,
  };
  const client = postgres(url, options);
  try {
    await client`create table retained(value int)`;
    const [backend] = await client`select pg_backend_pid() as pid`;
    const pending = client.begin(async (tx) => {
      await tx`insert into retained values (1)`;
      await sql`select pg_terminate_backend(${backend!.pid})`;
      await closed.promise;
      await tx`select 1`;
    });
    await expect(pending).rejects.toThrow();
    await client.begin(async (tx) => {
      await tx`insert into retained values (2)`;
    });
    expect(await sql`select * from retained`).toMatchObject([{ value: 2 }]);
  } finally {
    await client.end({ timeout: 1 });
  }
});
