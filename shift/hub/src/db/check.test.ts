import { randomBytes } from "node:crypto";
import postgres, { type Sql } from "postgres";
import { afterAll, expect, onTestFinished, test } from "vitest";
import { adminUrl, databaseUrl } from "../test/database.ts";
import { checkDatabase, verified } from "./check.ts";
import { migrateDatabase } from "./migrate.ts";

const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
afterAll(() => admin.end());

/** A database of a user who may do only what they are granted. */
async function database(options = "") {
  const name = `check_${randomBytes(6).toString("hex")}`;
  await admin.unsafe(`create role ${name} login password 'synthetic'`);
  await admin.unsafe(`create database ${name} ${options}`);
  const url = Object.assign(new URL(databaseUrl(name)), {
    username: name,
    password: "synthetic",
  }).href;
  const open = (to: string) => postgres(to, { max: 1, fetch_types: false, onnotice: () => {} });
  const [one, two, root] = [open(url), open(url), open(databaseUrl(name))];
  onTestFinished(async () => {
    await Promise.all([one, two, root].map((sql) => sql.end()));
    await admin.unsafe(`drop database ${name} with (force)`);
    await admin.unsafe(`drop role ${name}`);
  });
  const grant = async () => {
    await root.unsafe(`grant create on database ${name} to ${name}`);
    await root.unsafe(`grant create on schema public to ${name}`);
  };
  return { name, url, one, two, root, grant, check: () => checkDatabase(one, two) };
}

test("a user with the two rights it asks for can set up a hub, and nobody with less", async () => {
  const { name, url, root, check } = await database();
  await expect(check()).rejects.toThrow(`grant create on database ${name} to ${name}`);
  await root.unsafe(`grant create on database ${name} to ${name}`);
  await expect(check()).rejects.toThrow(`grant create on schema public to ${name}`);
  await root.unsafe(`grant create on schema public to ${name}`);
  expect(await check()).toBe("empty");
  await migrateDatabase(url);
  expect(await check()).toBe("ready");
  await root.unsafe("alter table job owner to postgres");
  await expect(check()).rejects.toThrow("job");
});
test("a database that holds anything else is left alone", async () => {
  const { root, grant, check } = await database();
  await grant();
  await root.unsafe("create table customer (id int)");
  await expect(check()).rejects.toThrow("customer");
  await root.unsafe("drop table customer");
  // A first start that failed leaves this behind.
  await root.unsafe("create schema drizzle create table __drizzle_migrations (hash text)");
  expect(await check()).toBe("empty");
});
test("what a hub cannot live with is refused", async () => {
  const latin = await database("encoding 'LATIN1' locale 'C' template template0");
  await latin.grant();
  await expect(latin.check()).rejects.toThrow("LATIN1");
  const { name, one, two, grant, check } = await database();
  await grant();
  await admin.unsafe(`alter role ${name} connection limit 21`);
  await expect(check()).rejects.toThrow("21");
  await admin.unsafe(`alter role ${name} connection limit 22`);
  expect(await check()).toBe("empty");
  // As behind a pooler: both clients get the same server process.
  await expect(checkDatabase(one, one)).rejects.toThrow("pooler");
  // Each its own process, but what one says does not reach the other.
  const deaf = new Proxy(two, {
    get: (sql, key) => (key === "notify" ? async () => {} : Reflect.get(sql, key)),
  }) as Sql;
  await expect(checkDatabase(one, deaf)).rejects.toThrow("pooler");
});
test("only an address whose server proves who it is will do", () => {
  const at = "postgres://shift:p%40ss@db.example.com";
  for (const url of [
    `${at}/shift`,
    `${at}/shift?sslmode=require`,
    "postgres://shift:x@10.0.0.7/shift?sslmode=verify-full",
    "postgres://db.example.com/shift?sslmode=verify-full",
    "mysql://shift:x@db.example.com/shift?sslmode=verify-full",
    "db.example.com",
  ])
    expect(() => verified(url), url).toThrow();
  expect(verified(`${at}:6432/shift?sslmode=verify-full`).port).toBe("6432");
});
