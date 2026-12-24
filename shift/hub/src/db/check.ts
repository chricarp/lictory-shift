// What a hub needs from a PostgreSQL that did not come with it: `deploy/database.sh check` runs this in the hub's image.
import { isIP } from "node:net";
import type { Sql } from "postgres";
import { readConfig } from "../config.ts";
import { connect } from "./client.ts";

/** What stands in the way, in one line that says what to do. */
export class Unfit extends Error {}

/** The connections of one hub: its pool, the one that listens, and one for the migration. */
const CONNECTIONS = 22;

/** Passwords and code travel here, so the server has to prove who it is. */
export function verified(url: string) {
  let parsed: URL;
  try {
    parsed = new URL(url);
    if (!/^postgres(ql)?:$/.test(parsed.protocol) || !parsed.username) throw new Error();
  } catch {
    throw new Unfit(
      "SHIFT_DATABASE_URL is not of the form postgres://user:password@host:5432/database?sslmode=verify-full. Write special characters in the password as in a web address: @ is %40, $ is %24.",
    );
  }
  if (parsed.searchParams.get("sslmode") !== "verify-full")
    throw new Unfit(
      "Add ?sslmode=verify-full to SHIFT_DATABASE_URL. Without it nobody notices a server that only pretends to be yours.",
    );
  if (isIP(parsed.hostname.replace(/^\[|\]$/g, "")))
    throw new Unfit(
      "Give the server's name in SHIFT_DATABASE_URL, not its number: its certificate is for the name.",
    );
  return parsed;
}

const unknownAuthority = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
]);
export function explain(error: unknown, url: URL): Unfit {
  if (error instanceof Unfit) return error;
  const { code = "", message } = error as { code?: string; message: string };
  const at = `${url.hostname}:${url.port || 5432}`;
  const database = decodeURIComponent(url.pathname.slice(1));
  if (["ENOTFOUND", "EAI_AGAIN"].includes(code))
    return new Unfit(`This server does not find ${url.hostname}. Check the name and DNS.`);
  if (/^(ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|CONNECT_TIMEOUT)$/.test(code))
    return new Unfit(
      `Nothing answers at ${at}. Check the address, and that the firewall lets this server in.`,
    );
  if (unknownAuthority.has(code))
    return new Unfit(
      `This server does not know who signed the certificate of ${at}. Put the authority's certificate into ca.pem, beside setup.sh.`,
    );
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID")
    return new Unfit(
      `The certificate at ${at} is not for ${url.hostname}. Use a name that is in it.`,
    );
  if (code === "CERT_HAS_EXPIRED")
    return new Unfit(`The certificate at ${at} has expired. Renew it.`);
  if (code.startsWith("ERR_SSL") || code === "ECONNRESET")
    return new Unfit(`${at} does not speak TLS. Turn it on there: ssl = on, with a certificate.`);
  if (code === "3D000")
    return new Unfit(
      `There is no database ${database}. Create it: create database "${database}" encoding 'UTF8'`,
    );
  return new Unfit(`PostgreSQL at ${at} says: ${message}`);
}

const processOf = async (sql: Sql) =>
  (await sql<{ pid: number }[]>`select pg_backend_pid() as pid`)[0]!.pid;
/** Two clients of one server process, or one client that changes its own, are behind a pooler. */
async function pooled(one: Sql, two: Sql) {
  const first = await processOf(one);
  if (first === (await processOf(two))) return true;
  const moved = await two.begin(async (tx) => {
    const [held] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
    return held!.pid === first || (await processOf(one)) !== first;
  });
  if (moved) return true;
  // Whatever stands between, this is what the hub lives on.
  const heard = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => heard.resolve(false), 5000);
  const channel = `shift_check_${first}`;
  try {
    await one.listen(channel, () => heard.resolve(true));
    await two.notify(channel, "");
    return !(await heard.promise);
  } finally {
    clearTimeout(timer);
  }
}

/** Throws `Unfit`, or says whether Shift is in there already. */
export async function checkDatabase(one: Sql, two: Sql): Promise<"empty" | "ready"> {
  const [is] = await one`
    select current_setting('server_version_num')::int / 10000 as version,
      current_setting('server_encoding') as encoding,
      pg_is_in_recovery() or current_setting('transaction_read_only')::bool as "readOnly",
      quote_ident(current_user) as "user", quote_ident(current_database()) as database,
      current_schema() is not distinct from 'public' as "inPublic",
      has_database_privilege(current_database(), 'CREATE') as "mayAddSchemas",
      coalesce(has_schema_privilege(to_regnamespace('public'), 'CREATE'), false) as "mayAddTables",
      to_regclass('public.audit_seal') is not null and to_regclass('public.worker_pass') is not null as ours,
      (select min(n) from (select rolconnlimit from pg_roles where rolname = current_user
        union all select datconnlimit from pg_database where datname = current_database()
        union all select current_setting('max_connections')::int) as l(n) where n >= 0) as connections`;
  if (is!.version !== 17)
    throw new Unfit(`This is PostgreSQL ${is!.version}. Shift needs version 17.`);
  if (is!.readOnly)
    throw new Unfit("This PostgreSQL only reads: it is a copy. Use the address of the primary.");
  if (await pooled(one, two))
    throw new Unfit(
      "A connection pooler that changes connections between transactions stands before this PostgreSQL. Use the server's direct address, or a pooler in session mode.",
    );
  if (is!.encoding !== "UTF8")
    throw new Unfit(
      `The database has the encoding ${is!.encoding}. Create it with encoding 'UTF8'.`,
    );
  if (!is!.mayAddSchemas)
    throw new Unfit(
      `The user may not add a schema. Run: grant create on database ${is!.database} to ${is!.user}`,
    );
  if (!is!.mayAddTables)
    throw new Unfit(
      `The user may not add tables. Run there: grant create on schema public to ${is!.user}`,
    );
  if (!is!.inPublic)
    throw new Unfit(
      `New tables would not go into the schema public. Run: alter role ${is!.user} set search_path = public`,
    );
  if (is!.connections < CONNECTIONS)
    throw new Unfit(`Only ${is!.connections} connections are allowed. A hub needs ${CONNECTIONS}.`);

  const tables = await one<{ name: string; mine: boolean }[]>`
    select relname as name, pg_has_role(relowner, 'USAGE') as mine from pg_class c
    where relnamespace = 'public'::regnamespace and relkind in ('r', 'p', 'v', 'm', 'f')
      and not exists (select from pg_depend where classid = 'pg_class'::regclass and objid = c.oid and deptype = 'e')
    order by relname`;
  if (!is!.ours) {
    // Migrations that never got further than their own table are no data.
    const [other] = tables.length
      ? tables
      : await one<{ name: string }[]>`
          select 'drizzle.' || relname as name from pg_class
          where relnamespace = to_regnamespace('drizzle') and relkind = 'r' and relname <> '__drizzle_migrations'`;
    if (other)
      throw new Unfit(
        `The database ${is!.database} already holds something else, such as ${other.name}. Give Shift one of its own.`,
      );
    return "empty";
  }
  const foreign = tables.find((t) => !t.mine);
  if (foreign)
    throw new Unfit(
      `The table ${foreign.name} belongs to another user. Connect as that one, or make ${is!.user} the owner of all of Shift's tables.`,
    );
  return "ready";
}

if (import.meta.main) {
  try {
    const url = readConfig().SHIFT_DATABASE_URL;
    const parsed = verified(url);
    const [one, two] = [connect(url, 1), connect(url, 1)];
    try {
      console.log(await checkDatabase(one.sql, two.sql));
    } catch (error) {
      throw explain(error, parsed);
    }
  } catch (error) {
    const { code, message } = error as { code?: string; message: string };
    console.error(
      code === "EACCES"
        ? `${message}. The hub runs as user 1000, who has to be able to read it.`
        : message,
    );
    process.exitCode = 1;
  }
  process.exit();
}
