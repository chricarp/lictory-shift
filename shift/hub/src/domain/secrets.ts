import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { and, asc, eq, gt } from "drizzle-orm";
import type { Config } from "../config.ts";
import type { Database, Executor } from "../db/client.ts";
import { secret } from "../db/schema.ts";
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
/** The same protection for what a table keeps itself, because it is large. */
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

/** Encrypts everything with the new key that still is not. Safe to repeat, and while hubs run. */
export async function rotateSecrets(db: Database, config: Keys): Promise<number> {
  const current = keyId(config.SHIFT_ENCRYPTION_KEY);
  let rotated = 0;
  for (let after = ""; ;) {
    const rows = await db
      .select()
      .from(secret)
      .where(gt(secret.id, after))
      .orderBy(asc(secret.id))
      .limit(200);
    if (!rows.length) return rotated;
    after = rows.at(-1)!.id;
    for (const row of rows) {
      if (current.equals(row.ciphertext.subarray(0, 4))) continue;
      const aad = bound(row.organizationId, row.id, row.purpose);
      const changed = await db
        .update(secret)
        .set({ ciphertext: encrypt(config, aad, decrypt(config, aad, row.ciphertext)) })
        // Only what was read: somebody may have replaced it meanwhile.
        .where(and(eq(secret.id, row.id), eq(secret.ciphertext, row.ciphertext)))
        .returning({ id: secret.id });
      rotated += changed.length;
    }
  }
}
