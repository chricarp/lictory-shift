import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Config } from "../config.ts";
import type { Executor } from "../db/client.ts";
import { secret } from "../db/schema.ts";
import { newId } from "./core.ts";

// AES-256-GCM. The organization, row and purpose are authenticated with it, so a ciphertext copied
// to another row or organization does not decrypt.

type Key = Pick<Config, "SHIFT_ENCRYPTION_KEY">;
const bound = (organizationId: string, id: string, purpose: string) =>
  Buffer.from(JSON.stringify([organizationId, id, purpose]));

export async function storeSecret(
  tx: Executor,
  config: Key,
  organizationId: string,
  purpose: string,
  value: string,
): Promise<string> {
  const id = newId("sec");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(config.SHIFT_ENCRYPTION_KEY, "hex"), iv);
  cipher.setAAD(bound(organizationId, id, purpose));
  const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  await tx
    .insert(secret)
    .values({
      id,
      organizationId,
      purpose,
      ciphertext: Buffer.concat([iv, cipher.getAuthTag(), body]),
    });
  return id;
}
export async function readSecret(
  tx: Executor,
  config: Key,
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
  const decipher = createDecipheriv(
    "aes-256-gcm",
    Buffer.from(config.SHIFT_ENCRYPTION_KEY, "hex"),
    row.ciphertext.subarray(0, 12),
  );
  decipher.setAAD(bound(organizationId, id, purpose));
  decipher.setAuthTag(row.ciphertext.subarray(12, 28));
  return Buffer.concat([decipher.update(row.ciphertext.subarray(28)), decipher.final()]).toString(
    "utf8",
  );
}
export async function deleteSecret(
  tx: Executor,
  organizationId: string,
  id: string,
): Promise<void> {
  await tx.delete(secret).where(and(eq(secret.id, id), eq(secret.organizationId, organizationId)));
}
