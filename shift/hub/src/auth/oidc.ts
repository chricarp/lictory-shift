import { createHmac } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { resolveTxt } from "node:dns/promises";
import type { oidcInput, OidcSettings } from "@lictory/shift-contracts";
import { makeSignature, symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { and, desc, eq, or, sql } from "drizzle-orm";
import * as oidc from "openid-client";
import { z } from "zod";
import { member, session, user } from "../db/auth-schema.ts";
import type { Executor } from "../db/client.ts";
import { auditEntry, federatedIdentity, signInProvider, type SignInTest } from "../db/schema.ts";
import { actor, loadPerson, refresh, requireCan, type Principal } from "../domain/access.ts";
import {
  hash,
  newId,
  newSecret,
  notFound,
  rootCause,
  ShiftError,
  write,
  type Hub,
} from "../domain/core.ts";
import {
  consumeInvitation,
  lockOrganization,
  newUser,
  requireRecoveryOwner,
} from "../domain/organizations.ts";
import { deleteSecret, readSecret, storeSecret } from "../domain/secrets.ts";
import { SESSION_SECONDS, type Auth } from "./auth.ts";
import { readClaims, Refused, wantsMore, type Claims, type Identity } from "./claims.ts";
import { destination, guardedFetch } from "./network.ts";

type Input = z.infer<typeof oidcInput>;
type Provider = typeof signInProvider.$inferSelect;
const callback = (hub: Hub, id: string) =>
  new URL(`/api/v1/sso/${id}/callback`, hub.config.SHIFT_URL).href;
const failed = () =>
  new ShiftError(
    "unauthenticated",
    "Single sign-on failed. Start again, or ask an owner: they see why in the sign-on settings.",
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
  const row = await provider(hub.db, p.organizationId);
  const problems = await hub.db
    .select({ at: auditEntry.at, names: auditEntry.names, data: auditEntry.data })
    .from(auditEntry)
    .where(
      and(
        eq(auditEntry.organizationId, p.organizationId),
        eq(auditEntry.action, "sso.login"),
        sql`${auditEntry.data} ? 'reason'`,
        sql`${auditEntry.at} > now() - interval '30 days'`,
      ),
    )
    .orderBy(desc(auditEntry.id))
    .limit(5);
  return {
    settings: row?.settings ?? null,
    redirectUri: callback(hub, p.organizationId),
    test: row?.test ?? null,
    scim: {
      enabled: !!row?.scimTokenHash,
      address: new URL("/scim/v2", hub.config.SHIFT_URL).href,
    },
    /** Sign-ins that failed, or worked with something missing, newest first. */
    problems: problems.map(({ at, names, data }) => ({
      at,
      who: names?.target ?? null,
      reason: String(data.reason),
    })),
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
  const { hostname, pathname } = new URL(settings.issuer);
  if (
    /^login\.microsoftonline\.|\.microsoftonline\.cn$/.test(hostname) &&
    !/[0-9a-f-]{36}/.test(pathname)
  )
    throw new ShiftError(
      "invalid",
      `Use your own tenant's issuer: https://${hostname}/<tenant ID>/v2.0.`,
    );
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
          guardedFetch(
            hub.config,
            new URL(url),
            {
              method: options.method,
              headers: options.headers,
              body: options.body?.toString(),
            },
            // What the provider says about a refusal is what an administrator needs.
            true,
          ),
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
      [data.token_endpoint, data.authorization_endpoint, data.jwks_uri, data.userinfo_endpoint].map(
        (url) => url && destination(hub.config, new URL(url)),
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
      const same =
        !!old &&
        !clientSecret &&
        isDeepStrictEqual(trusted(old.settings), trusted(settings as OidcSettings));
      const test = same ? old.test : null;
      if (settings.enforce) {
        await requireRecoveryOwner(w);
        if (!test?.ok)
          throw new ShiftError(
            "conflict",
            "Save without requiring it, then test a sign-in. It can be required once one worked.",
          );
      }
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
      const row = { organizationId, settings, secretId, test, revision: newId("rev") };
      await w.tx
        .insert(signInProvider)
        .values(row)
        .onConflictDoUpdate({ target: signInProvider.organizationId, set: row });
      // Sessions rest on what vouched for them.
      if (!same) await dropSessions(w.tx, organizationId);
    } else {
      await w.tx.delete(signInProvider).where(eq(signInProvider.organizationId, organizationId));
      await dropSessions(w.tx, organizationId);
    }
    if (old && (!input || input.clientSecret))
      await deleteSecret(w.tx, organizationId, old.secretId);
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

/** What a tested sign-in proved. Anything else can change without another test. */
const trusted = ({ issuer, clientId, domains, mappings }: OidcSettings) => ({
  issuer,
  clientId,
  domains,
  mappings,
});
const dropSessions = (tx: Executor, organizationId: string) =>
  tx.delete(session).where(eq(session.activeOrganizationId, organizationId));

/** Gives the directory a new token for `/scim/v2`, or takes the present one away. */
export function setScim(hub: Hub, p: Principal, enabled: boolean): Promise<string | null> {
  return write(hub, p.organizationId, async (w) => {
    await lockOrganization(w);
    const by = await refresh(w.tx, p);
    requireCan(by, "manageSignIn");
    const token = enabled ? newSecret("scim") : null;
    const [row] = await w.tx
      .update(signInProvider)
      .set({ scimTokenHash: token && hash(token) })
      .where(eq(signInProvider.organizationId, w.organizationId))
      .returning();
    if (!row) throw new ShiftError("conflict", "Set up single sign-on first.");
    await w.audit(actor(by), enabled ? "scim.enable" : "scim.disable", {
      kind: "organization",
      id: w.organizationId,
    });
    await w.notify("settings", w.organizationId);
    return token;
  });
}

const flow = z.object({
  organizationId: z.string(),
  revision: z.string(),
  state: z.string(),
  nonce: z.string(),
  verifier: z.string(),
  invitation: z.string().optional(),
  /** An owner tries the settings. Nobody is signed in by it. */
  test: z.boolean().optional(),
  expires: z.number(),
});
export async function beginTest(hub: Hub, p: Principal) {
  requireCan(p, "manageSignIn");
  return beginSso(hub, p.organizationId, { test: true });
}
export async function beginSso(
  hub: Hub,
  organizationId: string,
  { invitation, test }: { invitation?: string; test?: boolean } = {},
) {
  const row = await provider(hub.db, organizationId);
  if (!row) throw notFound("provider");
  const client = await discover(hub, row.settings);
  const verifier = oidc.randomPKCECodeVerifier();
  const nonce = oidc.randomNonce();
  const state = oidc.randomState();
  const url = oidc.buildAuthorizationUrl(client, {
    redirect_uri: callback(hub, organizationId),
    response_type: "code",
    // Okta leaves the groups out unless asked. Entra ID refuses scopes it does not know.
    scope: `openid email profile${client.serverMetadata().scopes_supported?.includes("groups") ? " groups" : ""}`,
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
      test,
      expires: Date.now() + 600_000,
    }),
  });
  return { url: url.href, cookie };
}

async function provision(hub: Hub, row: Provider, found: Identity, invitation?: string) {
  const { organizationId, settings } = row;
  const { email, sub } = found;
  return write(hub, organizationId, async (w) => {
    await lockOrganization(w);
    if ((await provider(w.tx, organizationId))?.revision !== row.revision)
      throw new Refused("The sign-on settings changed during this sign-in. Start again.");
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
      throw new Refused(
        "This address and this account of the provider belong to two different people here. After a change of address, let the directory update it, or remove and invite the person again.",
      );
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
      throw new Refused(
        identity?.blocked
          ? "This person was removed. Invite them again."
          : "An account with this address exists already and is no member.",
      );
    if (current && (invitation || identity?.blocked))
      throw new Refused("This person is a member already. Sign in without the invitation.");
    const invited = invitation ? await consumeInvitation(w, invitation, email) : null;
    const person = existing ?? (await newUser(w, email, found.name || email));
    const by = { kind: "person" as const, id: person.id, name: person.name };
    const managedRole = !current ? !invited : !!identity?.managedRole;
    // Not told is not the same as in no group: whoever has a role keeps it.
    const role = invited?.role ?? found.role ?? current?.role ?? settings.defaultRole;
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
    const now = new Date();
    await w.tx
      .update(member)
      .set({ signedInAt: now })
      .where(and(eq(member.organizationId, organizationId), eq(member.userId, person.id)));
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
      expiresAt: new Date(now.getTime() + SESSION_SECONDS * 1000),
      createdAt: now,
      updatedAt: now,
    });
    await w.audit(
      by,
      "sso.login",
      { kind: "person", id: person.id },
      found.role ? {} : { reason: TOO_MANY },
    );
    return token;
  });
}
const TOO_MANY =
  "The provider did not say which groups this person is in, so their role stayed as it was. Entra leaves groups out above 200: send only the groups assigned to the application.";

/** Why it failed, in words an administrator can act on. */
function reasonOf(error: unknown): string {
  if (error instanceof Refused || error instanceof ShiftError) return error.message;
  const { error: code, error_description: text } = error as {
    error?: unknown;
    error_description?: unknown;
  };
  const said = [code, text].filter((part) => typeof part === "string").join(": ");
  return (
    said ? `The provider refused: ${said}` : `Could not verify it: ${rootCause(error).message}`
  ).slice(0, 500);
}

async function claimsOf(
  hub: Hub,
  row: Provider,
  data: z.infer<typeof flow>,
  search: string,
): Promise<Claims> {
  const secret = await readSecret(hub.db, hub.config, row.organizationId, "oidc", row.secretId);
  const client = await discover(hub, row.settings, secret);
  const url = new URL(callback(hub, row.organizationId));
  url.search = search;
  const tokens = await oidc.authorizationCodeGrant(client, url, {
    expectedNonce: data.nonce,
    expectedState: data.state,
    pkceCodeVerifier: data.verifier,
    idTokenExpected: true,
  });
  const claims = { ...tokens.claims() } as Claims;
  if (!wantsMore(claims, row.settings) || !client.serverMetadata().userinfo_endpoint) return claims;
  try {
    // Refuses an answer about anybody but the subject of the verified token.
    const more = await oidc.fetchUserInfo(client, tokens.access_token, String(claims.sub));
    return { ...more, ...claims };
  } catch (error) {
    if (!claims.email) throw error;
    return { ...claims, unread: true };
  }
}

/** Ends a round trip to the provider: with a session, or with the result of an owner's test. */
export async function finishSso(
  hub: Hub,
  auth: Auth,
  id: string,
  search: string,
  cookie?: string,
): Promise<{ name: string; value: string } | null> {
  const data = await Promise.resolve(cookie)
    .then((value) => symmetricDecrypt({ key: hub.config.SHIFT_SECRET, data: value! }))
    .then((text) => flow.parse(JSON.parse(text)))
    .catch(() => null);
  if (!data || data.organizationId !== id || data.expires < Date.now()) throw failed();
  let found: Identity | null = null;
  let claims: Claims = {};
  try {
    const row = await provider(hub.db, id);
    if (row?.revision !== data.revision)
      throw new Refused("The sign-on settings changed during this sign-in. Start again.");
    claims = await claimsOf(hub, row, data, search);
    found = readClaims(claims, row.settings);
    if (data.test) return await recordTest(hub, data, found, null);
    const token = await provision(hub, row, found, data.invitation);
    const context = await auth.$context;
    const signature = await makeSignature(token, context.secret);
    return { name: context.authCookies.sessionToken.name, value: `${token}.${signature}` };
  } catch (error) {
    const reason = reasonOf(error);
    console.warn(
      JSON.stringify({
        level: "warn",
        time: new Date().toISOString(),
        message: "Single sign-on failed",
        organizationId: id,
        reason,
      }),
    );
    const email = found?.email ?? (typeof claims.email === "string" ? claims.email : null);
    if (data.test) return recordTest(hub, data, found, reason);
    const name = email ?? "Somebody";
    const subject = { kind: "person" as const, id: "unknown", name };
    await write(hub, id, (w) => w.audit(subject, "sso.login", subject, { reason }, "failed"));
    throw failed();
  }
}
async function recordTest(
  hub: Hub,
  data: z.infer<typeof flow>,
  found: Identity | null,
  reason: string | null,
): Promise<null> {
  const settings = (await provider(hub.db, data.organizationId))?.settings;
  const test: SignInTest = {
    at: new Date().toISOString(),
    ok: reason === null,
    reason: reason ?? (found!.role ? null : TOO_MANY),
    email: found?.email ?? null,
    role: found?.role ?? settings?.defaultRole ?? null,
  };
  await hub.db
    .update(signInProvider)
    .set({ test })
    .where(
      and(
        eq(signInProvider.organizationId, data.organizationId),
        eq(signInProvider.revision, data.revision),
      ),
    );
  return null;
}
