import { randomBytes } from "node:crypto";
import postgres from "postgres";
import { expect, onTestFinished, test } from "vitest";
import { adminUrl, databaseUrl } from "../test/database.ts";
import { migrateDatabase } from "./migrate.ts";

test("a hub does not start on the database of a newer one, and changes nothing there", async () => {
  const name = `migrate_${randomBytes(6).toString("hex")}`;
  const admin = postgres(adminUrl, { max: 1 });
  await admin.unsafe(`create database ${name}`);
  onTestFinished(async () => {
    await admin.unsafe(`drop database ${name} with (force)`);
    await admin.end();
  });
  const url = databaseUrl(name);
  await migrateDatabase(url);
  // Every start after the first.
  await migrateDatabase(url);
  const sql = postgres(url, { max: 1 });
  onTestFinished(() => sql.end());
  await sql`insert into drizzle.__drizzle_migrations (hash, created_at)
    select 'later', max(created_at) + 1 from drizzle.__drizzle_migrations`;
  await expect(migrateDatabase(url)).rejects.toThrow("newer version");
  expect(
    await sql`select hash from drizzle.__drizzle_migrations where hash = 'later'`,
  ).toHaveLength(1);
});
