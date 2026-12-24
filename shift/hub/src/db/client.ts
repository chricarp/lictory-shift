import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as authSchema from "./auth-schema.ts";
import * as schema from "./schema.ts";

const all = { ...authSchema, ...schema };
export function connect(url: string, max = 10) {
  // Lists are JSON. The driver's optional array type lookup can reject outside a query on reconnect.
  const sql = postgres(url, { max, fetch_types: false, onnotice: () => {} });
  return { sql, db: drizzle(sql, { schema: all }), close: () => sql.end({ timeout: 5 }) };
}
export type Connection = ReturnType<typeof connect>;
export type Database = Connection["db"];
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type Executor = Database | Transaction;
