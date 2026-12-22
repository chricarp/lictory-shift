import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  hkdfSync,
  randomBytes,
  sign,
} from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Receiver } from "@lictory/shift-contracts/notifications";
import { guardedFetch } from "../auth/network.ts";
import { secret } from "../db/schema.ts";
import { write, type Hub } from "../domain/core.ts";
import { lockOrganization } from "../domain/organizations.ts";
import { readSecret, storeSecret } from "../domain/secrets.ts";

export async function vapid(hub: Hub, organizationId: string) {
  const key = createECDH("prime256v1");
  const find = and(eq(secret.organizationId, organizationId), eq(secret.purpose, "vapid"));
  let [row] = await hub.db.select({ id: secret.id }).from(secret).where(find);
  if (!row)
    row = await write(hub, organizationId, async (w) => {
      await lockOrganization(w);
      const [existing] = await w.tx.select({ id: secret.id }).from(secret).where(find);
      if (existing) return existing;
      key.generateKeys();
      return {
        id: await storeSecret(
          w.tx,
          hub.config,
          organizationId,
          "vapid",
          key.getPrivateKey("base64"),
        ),
      };
    });
  key.setPrivateKey(
    await readSecret(hub.db, hub.config, organizationId, "vapid", row.id),
    "base64",
  );
  return key;
}

type Subscription = Extract<Receiver, { method: "push" }>;

// RFC 8291, one aes128gcm record. The signing key never participates in key agreement.
function encrypt(to: Subscription, data: string) {
  const sender = createECDH("prime256v1");
  const publicKey = sender.generateKeys();
  const client = Buffer.from(to.keys.p256dh, "base64url");
  const auth = Buffer.from(to.keys.auth, "base64url");
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), client, publicKey]);
  const ikm = hkdfSync("sha256", sender.computeSecret(client), auth, info, 32);
  const salt = randomBytes(16);
  const derive = (name: string, size: number) =>
    Buffer.from(hkdfSync("sha256", ikm, salt, "Content-Encoding: " + name + "\0", size));
  const cipher = createCipheriv("aes-128-gcm", derive("aes128gcm", 16), derive("nonce", 12));
  const body = Buffer.concat([
    salt,
    Buffer.from([0, 0, 16, 0, 65]),
    publicKey,
    cipher.update(data + "\x02"),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  if (body.length > 4096) throw new Error("Push message too large.");
  return new Uint8Array(body);
}

export async function push(
  hub: Hub,
  organizationId: string,
  to: Subscription,
  data: object,
  tag: string,
) {
  const key = await vapid(hub, organizationId);
  const pub = key.getPublicKey();
  const privateKey = createPrivateKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      x: pub.subarray(1, 33).toString("base64url"),
      y: pub.subarray(33).toString("base64url"),
      d: Buffer.from(key.getPrivateKey("hex").padStart(64, "0"), "hex").toString("base64url"),
    },
  });
  const url = new URL(to.endpoint);
  const encode = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const token =
    encode({ typ: "JWT", alg: "ES256" }) +
    "." +
    encode({
      aud: url.origin,
      exp: Math.floor(Date.now() / 1000) + 3600,
      sub: hub.config.SHIFT_SMTP_FROM
        ? "mailto:" + hub.config.SHIFT_SMTP_FROM
        : hub.config.SHIFT_URL,
    });
  const signature = sign("sha256", Buffer.from(token), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  // A browser subscription cannot use the private host exception for administrators.
  const response = await guardedFetch(
    { ...hub.config, SHIFT_IDENTITY_PRIVATE_HOSTS: undefined },
    url,
    {
      method: "POST",
      headers: {
        authorization: `vapid t=${token}.${signature}, k=${pub.toString("base64url")}`,
        TTL: "300",
        Topic: tag.slice(0, 32),
        "content-type": "application/octet-stream",
        "content-encoding": "aes128gcm",
      },
      body: encrypt(to, JSON.stringify({ ...data, tag })),
    },
    true,
  );
  if (response.status === 410 || response.status === 404) return false;
  if (!response.ok) throw new Error("Push refused.");
  return true;
}
