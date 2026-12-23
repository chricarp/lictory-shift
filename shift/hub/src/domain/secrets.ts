import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { Config } from "../config.ts";
import type { Database, Executor } from "../db/client.ts";
import { jobFile, jobSession, secret } from "../db/schema.ts";
import { newId } from "./core.ts";

// AES-256-GCM. The organization, row and purpose are authenticated with it, so a ciphertext copied
// to another row or organization does not decrypt. Stored: key id (4), iv (12), tag (16), body.

type Keys = Pick<Config, "SHIFT_ENCRYPTION_KEY" | "SHIFT_ENCRYPTION_KEY_OLD">;
const keyId = (key: string) =>
  createHash("sha256").update("shift/key/").update(key).digest().subarray(0, 4);
const bound = (organizationId: string, id: string, purpose: string) =>
  Buffer.from(JSON.stringify([organizationId, id, purpose]));

function encrypt({ SHIFT_ENCRYPTION_KEY: key }: Keys, aad: Buffer, value: string | Buffer): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "hex"), iv);
  cipher.setAAD(aad);
  const body = Buffer.concat([cipher.update(value as string, "utf8"), cipher.final()]);
  return Buffer.concat([keyId(key), iv, cipher.getAuthTag(), body]);
}
function decrypt(keys: Keys, aad: Buffer, stored: Buffer): Buffer {
  const key = [keys.SHIFT_ENCRYPTION_KEY, keys.SHIFT_ENCRYPTION_KEY_OLD].find(
    (k) => k && keyId(k).equals(stored.subarray(0, 4)),
  );
  if (!key)
    throw new Error(
      "A stored credential was encrypted with another key. Set SHIFT_ENCRYPTION_KEY_OLD to the key used before.",
    );
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key, "hex"), stored.subarray(4, 16));
  decipher.setAAD(aad);
  decipher.setAuthTag(stored.subarray(16, 32));
  return Buffer.concat([decipher.update(stored.subarray(32)), decipher.final()]);
}
/** What the tables of large things use, which they encrypt themselves. */
export const purposes = { file: "job.file", session: "job.session" } as const;
export const seal = (
  config: Keys,
  organizationId: string,
  id: string,
  purpose: string,
  value: Buffer,
): Buffer => encrypt(config, bound(organizationId, id, purpose), value);
export const unseal = (
  config: Keys,
  organizationId: string,
  id: string,
  purpose: string,
  stored: Buffer,
): Buffer => decrypt(config, bound(organizationId, id, purpose), stored);

export async function storeSecret(
  tx: Executor,
  config: Keys,
  organizationId: string,
  purpose: string,
  value: string,
): Promise<string> {
  const id = newId("sec");
  const ciphertext = encrypt(config, bound(organizationId, id, purpose), value);
  await tx.insert(secret).values({ id, organizationId, purpose, ciphertext });
  return id;
}
export async function readSecret(
  tx: Executor,
  config: Keys,
  organizationId: string,
  purpose: string,
  id: string,
): Promise<string> {
  const [row] = await tx
    .select()
    .from(secret)
    .where(
      and(
        eq(secret.id, id),
        eq(secret.organizationId, organizationId),
        eq(secret.purpose, purpose),
      ),
    );
  if (!row) throw new Error(`Secret ${id} (${purpose}) is missing.`);
  return decrypt(config, bound(organizationId, id, purpose), row.ciphertext).toString("utf8");
}
export async function deleteSecret(
  tx: Executor,
  organizationId: string,
  id: string,
): Promise<void> {
  await tx.delete(secret).where(and(eq(secret.id, id), eq(secret.organizationId, organizationId)));
}

/** Every column that holds what this file encrypts, and what each row's purpose is. */
export const sealed = [
  { table: secret, id: secret.id, column: secret.ciphertext, purpose: secret.purpose },
  { table: jobFile, id: jobFile.id, column: jobFile.content, purpose: sql`${purposes.file}` },
  {
    table: jobSession,
    id: jobSession.jobId,
    column: jobSession.archive,
    purpose: sql`${purposes.session}`,
  },
] as const;

/**
 * Encrypts everything with the new key that still is not. Safe to repeat, and while hubs run.
 * `left`: rows only the old key opens, such as those of a hub not restarted yet. `lost`: neither does.
 */
export async function rotateSecrets(db: Database, config: Keys) {
  const { SHIFT_ENCRYPTION_KEY: key, SHIFT_ENCRYPTION_KEY_OLD: old } = config;
  let [rotated, left, lost] = [0, 0, 0];
  for (const { table, id, column, purpose } of sealed) {
    const from = sql`substring(${column} from 1 for 4)`;
    const stale = await db
      .select({ id: sql<string>`${id}` })
      .from(table)
      .where(sql`${from} <> ${keyId(key)}`);
    // One at a time: a conversation can have many megabytes.
    for (const { id: at } of old ? stale : []) {
      const [row] = await db
        .select({
          organizationId: table.organizationId,
          purpose: sql<string>`${purpose}`,
          stored: sql<Buffer>`${column}`,
        })
        .from(table)
        .where(and(eq(id, at), sql`${from} = ${keyId(old!)}`));
      if (!row) continue;
      const aad = bound(row.organizationId, at, row.purpose);
      const again = encrypt(config, aad, decrypt(config, aad, row.stored));
      // Only what was read: somebody may have replaced it meanwhile. The iv is never the same twice.
      const { count } = await db.execute(
        sql`update ${table} set ${sql.identifier(column.name)} = ${again}
          where ${eq(id, at)} and substring(${column} from 5 for 12) = ${row.stored.subarray(4, 16)}`,
      );
      rotated += count;
    }
    const [rest] = await db
      .select({
        left: sql<number>`(count(*) filter (where ${from} = ${old ? keyId(old) : null}))::int`,
        all: sql<number>`count(*)::int`,
      })
      .from(table)
      .where(sql`${from} <> ${keyId(key)}`);
    left += rest!.left;
    lost += rest!.all - rest!.left;
  }
  return { rotated, left, lost };
}
