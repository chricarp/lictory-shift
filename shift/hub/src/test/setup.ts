import postgres from "postgres";
import { migrateDatabase } from "../db/migrate.ts";
import { adminUrl, databaseUrl, TEMPLATE } from "./database.ts";

/** One migrated template per run; every test file clones it. */
export default async function setup() {
  const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
  const stale = await admin<
    { datname: string }[]
  >`select datname from pg_database where datname like ${`${TEMPLATE}%`}`;
  for (const { datname } of stale)
    await admin.unsafe(`drop database if exists "${datname}" with (force)`);
  await admin.unsafe(`create database "${TEMPLATE}"`);
  await admin.end();
  await migrateDatabase(databaseUrl(TEMPLATE));
}
