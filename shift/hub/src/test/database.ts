import { basename } from "node:path";

export const adminUrl =
  process.env.SHIFT_TEST_DATABASE_URL ?? "postgres://postgres:shift@127.0.0.1:5544/shift";
export const databaseUrl = (name: string) =>
  Object.assign(new URL(adminUrl), { pathname: `/${name}` }).href;
/** Checkouts tested at the same time share one server, so the name tells them apart. */
export const TEMPLATE = `shift_test_${basename(new URL("../../../..", import.meta.url).pathname)
  .replace(/[^a-z0-9]/gi, "_")
  .toLowerCase()
  .slice(-30)}`;
