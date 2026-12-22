import postgres from "postgres";
import type { TestProject } from "vitest/node";
import { migrateDatabase } from "../db/migrate.ts";
import { adminUrl, databaseUrl } from "./database.ts";

declare module "vitest" {
  export interface ProvidedContext {
    template: string;
  }
}

/** One migrated template per run; every test file clones it. Runs at the same time never meet. */
export default async function setup(project: TestProject) {
  const template = `shift_test_${Date.now()}_${process.pid}`;
  const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
  const drop = async (belongs: (name: string) => boolean) => {
    const rows = await admin<{ datname: string }[]>`
      select datname from pg_database where datname like 'shift\\_test\\_%'`;
    for (const { datname } of rows.filter((r) => belongs(r.datname)))
      await admin.unsafe(`drop database if exists "${datname}" with (force)`);
  };
  // What a killed run left behind.
  await drop((name) => Date.now() - Number(name.split("_")[2]) > 3600_000);
  await admin.unsafe(`create database "${template}"`);
  await migrateDatabase(databaseUrl(template));
  project.provide("template", template);
  return async () => {
    await drop((name) => name.startsWith(template));
    await admin.end();
  };
}
