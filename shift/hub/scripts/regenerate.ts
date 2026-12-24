// Until the first release there is one migration, written again from the schema, plus `after.sql` for
// what Drizzle cannot express. After the release migrations only add: use `db:generate`.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, rmSync } from "node:fs";

const drizzle = (...args: string[]) =>
  execFileSync("node_modules/.bin/drizzle-kit", ["generate", ...args], { stdio: "inherit" });
rmSync("drizzle", { recursive: true, force: true });
drizzle("--name", "init");
appendFileSync(
  "drizzle/0000_init.sql",
  "\n--> statement-breakpoint\n" + readFileSync("scripts/after.sql", "utf8"),
);
