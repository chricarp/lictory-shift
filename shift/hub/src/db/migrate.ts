import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const migrationsFolder = fileURLToPath(new URL("../../drizzle", import.meta.url));

export async function migrateDatabase(url: string) {
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    // One hub migrates; others starting at the same time wait for it.
    await sql`select pg_advisory_lock(7446113)`;
    await migrate(drizzle(sql), { migrationsFolder });
  } finally {
    await sql.end();
  }
}

if (import.meta.main) {
  const url = process.env.SHIFT_DATABASE_URL;
  if (!url) throw new Error("Set SHIFT_DATABASE_URL.");
  await migrateDatabase(url);
  console.log("Database is up to date.");
}
