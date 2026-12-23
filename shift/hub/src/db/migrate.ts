import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const migrationsFolder = fileURLToPath(new URL("../../drizzle", import.meta.url));

export async function migrateDatabase(url: string) {
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    // One hub migrates; others starting at the same time wait for it.
    await sql`select pg_advisory_lock(7446113)`;
    const [used] =
      await sql`select to_regclass('drizzle.__drizzle_migrations') is not null as before`;
    if (used!.before) {
      // An older hub would start on it, answer that it is ready and fail wherever the two differ.
      const known = Math.max(
        ...readMigrationFiles({ migrationsFolder }).map((m) => m.folderMillis),
      );
      const [newest] = await sql`select max(created_at) as at from drizzle.__drizzle_migrations`;
      if (Number(newest!.at) > known)
        throw new Error(
          "A newer version of Shift has changed this database, and this one cannot use it. Start the newer version again, or restore the backup from before that update.",
        );
    }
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
