import { createHmac } from "node:crypto";
import { resolveTxt } from "node:dns/promises";
import type { oidcInput, OidcSettings } from "@lictory/shift-contracts";
import { makeSignature, symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { and, eq, or } from "drizzle-orm";
import * as oidc from "openid-client";
import { z } from "zod";
import { member, session, user } from "../db/auth-schema.ts";
import type { Executor } from "../db/client.ts";
import { federatedIdentity, signInProvider } from "../db/schema.ts";
import { actor, loadPerson, refresh, requireCan, type Principal } from "../domain/access.ts";
import { newId, newSecret, notFound, ShiftError, write, type Hub } from "../domain/core.ts";
import {
  consumeInvitation,
  lockOrganization,
  newUser,
  requireRecoveryOwner,
} from "../domain/organizations.ts";
import { deleteSecret, readSecret, storeSecret } from "../domain/secrets.ts";
import type { Auth } from "./auth.ts";
import { destination, guardedFetch } from "./network.ts";

type Input = z.infer<typeof oidcInput>;
type Provider = typeof signInProvider.$inferSelect;
const callback = (hub: Hub, id: string) =>
  new URL(`/api/v1/sso/${id}/callback`, hub.config.SHIFT_URL).href;
const failed = () =>
  new ShiftError(
    "unauthenticated",
    "Single sign-on failed. Start again or ask an administrator to check the provider.",
  );
const connectionError = () =>
  new ShiftError(
    "invalid",
    "Could not verify the OIDC issuer. Check discovery, key and token endpoints.",
  );

async function provider(db: Executor, id: string) {
  const [row] = await db.select().from(signInProvider).where(eq(signInProvider.organizationId, id));
  return row;
}
export async function readSso(hub: Hub, p: Principal) {
  requireCan(p, "manageSignIn");
  return {
    settings: (await provider(hub.db, p.organizationId))?.settings ?? null,
    redirectUri: callback(hub, p.organizationId),
  };
}

export function records(
  hub: Hub,
  p: Principal,
  input: Pick<Input, "domains" | "issuer" | "clientId">,
) {
  requireCan(p, "manageSignIn");
  return input.domains.map((domain) => ({
    name: `_lictory-shift.${domain}`,
    value:
      "shift-verification=" +
      createHmac("sha256", hub.config.SHIFT_SECRET)
        .update(JSON.stringify([p.organizationId, domain, input.issuer, input.clientId]))
        .digest("base64url"),
  }));
}

async function discover(hub: Hub, settings: OidcSettings, secret?: string) {
  try {
    const client = await oidc.discovery(
      new URL(settings.issuer),
      settings.clientId,
      secret,
      (server, client, body, headers) => {
        const method = server.token_endpoint_auth_methods_supported?.includes("client_secret_post")
          ? oidc.ClientSecretPost
          : oidc.ClientSecretBasic;
        return method(secret)(server, client, body, headers);
      },
      {
        [oidc.customFetch]: (url, options) =>
          guardedFetch(hub.config, new URL(url), {
            method: options.method,
            headers: options.headers,
            body: options.body?.toString(),
          }),
        execute: [oidc.enableNonRepudiationChecks],
      },
    );
    const data = client.serverMetadata();
    if (
      new URL(data.issuer).href !== new URL(settings.issuer).href ||
      !data.token_endpoint ||
      !data.authorization_endpoint ||
      !data.jwks_uri
    )
      throw connectionError();
    await Promise.all(
      [data.token_endpoint, data.authorization_endpoint, data.jwks_uri].map((url) =>
        destination(hub.config, new URL(url)),
      ),
    );
    return client;
  } catch {
    throw connectionError();
  }
}

export async function testSso(hub: Hub, p: Principal, input: Input) {
  const checks = records(hub, p, input);
  const client = await discover(hub, input);
  const keys = await guardedFetch(hub.config, new URL(client.serverMetadata().jwks_uri!))
    .then((res) => res.json())
    .catch(() => null);
  if (!z.object({ keys: z.array(z.object({ kty: z.string() })).min(1) }).safeParse(keys).success)
    throw connectionError();
  const missing = (
    await Promise.all(
      checks.map(async (record) => {
        const values = await resolveTxt(record.name).catch(() => []);
        return values.some((chunks) => chunks.join("") === record.value) ? null : record;
      }),
    )
  ).filter((record) => record !== null);
  return { verified: !missing.length, missing, redirectUri: callback(hub, p.organizationId) };
}

export async function configureSso(hub: Hub, p: Principal, input: Input | null) {
  requireCan(p, "manageSignIn");
  if (input && !(await testSso(hub, p, input)).verified)
    throw new ShiftError(
      "invalid",
      "Publish the DNS records returned by the connection test and try again.",
    );
  return write(hub, p.organizationId, async (w) => {
    await lockOrganization(w);
    const by = await refresh(w.tx, p);
    requireCan(by, "manageSignIn");
    const organizationId = w.organizationId;
    const old = await provider(w.tx, organizationId);
    if (input) {
      const { clientSecret, ...settings } = input;
      if (settings.enforce) await requireRecoveryOwner(w);
      if (
        !clientSecret &&
        (!old ||
          old.settings.issuer !== settings.issuer ||
          old.settings.clientId !== settings.clientId)
      )
        throw new ShiftError("invalid", "Enter a client secret for this provider.");
      const secretId = clientSecret
        ? await storeSecret(w.tx, hub.config, organizationId, "oidc", clientSecret)
        : old!.secretId;
      const row = { organizationId, settings, secretId, revision: newId("rev") };
      await w.tx
        .insert(signInProvider)
        .values(row)
        .onConflictDoUpdate({ target: signInProvider.organizationId, set: row });
    } else
      await w.tx.delete(signInProvider).where(eq(signInProvider.organizationId, organizationId));
    if (old && (!input || input.clientSecret))
      await deleteSecret(w.tx, organizationId, old.secretId);
    await w.tx.delete(session).where(eq(session.activeOrganizationId, organizationId));
    await w.audit(
      actor(by),
      input ? "sso.configure" : "sso.remove",
      { kind: "organization", id: organizationId },
      input
        ? {
            issuer: input.issuer,
            domains: input.domains,
            enforce: input.enforce,
            defaultRole: input.defaultRole,
            mappings: input.mappings,
          }
        : {},
    );
    await w.notify("settings", organizationId);
  });
}

const flow = z.object({
  organizationId: z.string(),
  revision: z.string(),
  state: z.string(),
  nonce: z.string(),
  verifier: z.string(),
  invitation: z.string().optional(),
  expires: z.number(),
});
export async function beginSso(hub: Hub, organizationId: string, invitation?: string) {
  const row = await provider(hub.db, organizationId);
  if (!row) throw notFound("provider");
  const client = await discover(hub, row.settings);
  const verifier = oidc.randomPKCECodeVerifier();
  const nonce = oidc.randomNonce();
  const state = oidc.randomState();
  const url = oidc.buildAuthorizationUrl(client, {
    redirect_uri: callback(hub, organizationId),
    response_type: "code",
    scope: "openid email profile",
    nonce,
    state,
    code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
    code_challenge_method: "S256",
  });
  const cookie = await symmetricEncrypt({
    key: hub.config.SHIFT_SECRET,
    data: JSON.stringify({
      organizationId,
      revision: row.revision,
      state,
      nonce,
      verifier,
      invitation,
      expires: Date.now() + 600_000,
    }),
  });
  return { url: url.href, cookie };
}

const claimsSchema = z
  .object({
    sub: z.string().min(1).max(255),
    email: z.email().max(254).toLowerCase(),
    email_verified: z.literal(true),
    name: z.string().trim().max(200).optional(),
  })
  .passthrough();

async function provision(
  hub: Hub,
  row: Provider,
  claims: z.infer<typeof claimsSchema>,
  invitation?: string,
) {
  const { organizationId, settings } = row;
  const { email, sub } = claims;
  if (!settings.domains.includes(email.split("@")[1]!)) throw failed();
  return write(hub, organizationId, async (w) => {
    await lockOrganization(w);
    if ((await provider(w.tx, organizationId))?.revision !== row.revision) throw failed();
    const [existing] = await w.tx.select().from(user).where(eq(user.email, email)).for("update");
    const identities = await w.tx
      .select()
      .from(federatedIdentity)
      .where(
        and(
          eq(federatedIdentity.organizationId, organizationId),
          or(
            existing ? eq(federatedIdentity.userId, existing.id) : undefined,
            and(eq(federatedIdentity.issuer, settings.issuer), eq(federatedIdentity.subject, sub)),
          ),
        ),
      );
    const [identity] = identities;
    if (
      identities.length > 1 ||
      (identity &&
        (identity.userId !== existing?.id ||
          (identity.issuer === settings.issuer && identity.subject !== sub)))
    )
      throw failed();
    const current = existing && (await loadPerson(w.tx, organizationId, existing.id, true));
    // An existing account needs a local membership. Rejoining by SSO also requires the previous
    // issuer/subject and a fresh invitation, so another tenant's provider cannot link by email.
    if (
      existing &&
      (!existing.emailVerified ||
        (!current &&
          !(
            invitation &&
            identity?.blocked &&
            identity.issuer === settings.issuer &&
            identity.subject === sub
          )))
    )
      throw failed();
    if (current && (invitation || identity?.blocked)) throw failed();
    const invited = invitation ? await consumeInvitation(w, invitation, email) : null;
    const person = existing ?? (await newUser(w, email, claims.name || email));
    const by = { kind: "person" as const, id: person.id, name: person.name };
    const managedRole = !current ? !invited : !!identity?.managedRole;
    const role =
      invited?.role ??
      settings.mappings.find((m) => {
        const value = claims[m.claim];
        return value === m.value || (Array.isArray(value) && value.includes(m.value));
      })?.role ??
      settings.defaultRole;
    if (!current) {
      await w.tx.insert(member).values({
        id: newId("mem"),
        userId: person.id,
        organizationId,
        role,
        createdAt: new Date(),
      });
      await w.audit(
        by,
        "sso.join",
        { kind: "person", id: person.id },
        { role, invitationId: invited?.id },
      );
      await w.notify("settings", person.id);
    } else if (managedRole && current.role !== role) {
      await w.tx
        .update(member)
        .set({ role })
        .where(and(eq(member.organizationId, organizationId), eq(member.userId, person.id)));
      await w.audit(
        by,
        "sso.role",
        { kind: "person", id: person.id },
        { role, previous: current.role },
      );
      await w.notify("settings", person.id);
    }
    const binding = { issuer: settings.issuer, subject: sub, blocked: false, managedRole };
    await w.tx
      .insert(federatedIdentity)
      .values({ organizationId, userId: person.id, ...binding })
      .onConflictDoUpdate({
        target: [federatedIdentity.organizationId, federatedIdentity.userId],
        set: binding,
      });
    const token = newSecret("session");
    await w.tx.insert(session).values({
      id: newId("ses"),
      token,
      userId: person.id,
      activeOrganizationId: organizationId,
      expiresAt: new Date(Date.now() + 7 * 86400_000),
      updatedAt: new Date(),
    });
    await w.audit(by, "sso.login", { kind: "person", id: person.id });
    return token;
  });
}

export async function finishSso(hub: Hub, auth: Auth, id: string, search: string, cookie?: string) {
  if (!cookie) throw failed();
  try {
    const data = flow.parse(
      JSON.parse(await symmetricDecrypt({ key: hub.config.SHIFT_SECRET, data: cookie })),
    );
    if (data.organizationId !== id || data.expires < Date.now()) throw failed();
    const row = await provider(hub.db, id);
    if (!row || row.revision !== data.revision) throw failed();
    const secret = await readSecret(hub.db, hub.config, id, "oidc", row.secretId);
    const client = await discover(hub, row.settings, secret);
    const url = new URL(callback(hub, id));
    url.search = search;
    const tokens = await oidc.authorizationCodeGrant(client, url, {
      expectedNonce: data.nonce,
      expectedState: data.state,
      pkceCodeVerifier: data.verifier,
      idTokenExpected: true,
    });
    const token = await provision(hub, row, claimsSchema.parse(tokens.claims()), data.invitation);
    const context = await auth.$context;
    const signature = await makeSignature(token, context.secret);
    return { name: context.authCookies.sessionToken.name, value: `${token}.${signature}` };
  } catch {
    throw failed();
  }
}
