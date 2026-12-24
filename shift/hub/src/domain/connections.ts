import { createHmac, timingSafeEqual } from "node:crypto";
import { hostConfig, type hostInput, type manifestInput } from "@lictory/shift-contracts/hosts";
import { and, eq, isNotNull, isNull, ne } from "drizzle-orm";
import type { z } from "zod";
import { connection, project } from "../db/schema.ts";
import { hostRow, hostWhere } from "../hosts/credentials.ts";
import { appClient, exchangeManifest, manifestForm, verifyInstallation } from "../hosts/github.ts";
import { webBase } from "../hosts/http.ts";
import { actor, refresh, requireCan, type Principal } from "./access.ts";
import { askHost } from "./checks.ts";
import { closeBreaker, openBreakers } from "./breaker.ts";
import {
  hash,
  newId,
  newSecret,
  notFound,
  ShiftError,
  write,
  type Hub,
  type Write,
} from "./core.ts";
import { deleteSecret, readSecret, storeSecret } from "./secrets.ts";

type Row = typeof connection.$inferSelect;
type Input = z.output<typeof hostInput>;
const webhook = (hub: Hub, org: string, id: string) =>
  hub.config.SHIFT_URL + "/api/v1/webhooks/" + org + "/" + id;
const view = (hub: Hub, row: Row) => ({
  id: row.id,
  name: row.name,
  kind: row.kind,
  config: hostConfig.parse(row.config),
  problem: row.problem,
  /** When it was last asked. Null: never. */
  checkedAt: row.checkedAt?.toISOString() ?? null,
  webhookUrl: webhook(hub, row.organizationId, row.id),
  webhookEnabled: !!row.webhookSecretId,
  configured: !!row.secretId && (!row.config.appId || !!row.config.installationId),
});
export async function readConnection(hub: Hub, p: Principal, id: string) {
  requireCan(p, "manageConnections");
  return view(hub, await hostRow(hub.db, p.organizationId, id));
}
export async function listConnections(hub: Hub, p: Principal) {
  requireCan(p, "manageConnections");
  const rows = await hub.db
    .select()
    .from(connection)
    .where(
      and(
        eq(connection.organizationId, p.organizationId),
        ne(connection.kind, "lictory"),
        // An app GitHub never made is nothing yet.
        isNotNull(connection.secretId),
      ),
    )
    .orderBy(connection.name);
  const down = await openBreakers(hub.db, p.organizationId);
  return rows.map((row) =>
    view(hub, {
      ...row,
      problem: row.problem ?? down(null, { id: row.id, connectionId: row.id })?.text ?? null,
    }),
  );
}
async function admin(w: Write, p: Principal) {
  const now = await refresh(w.tx, p);
  requireCan(now, "manageConnections");
  return actor(now);
}
async function locked(w: Write, id: string) {
  const [row] = await w.tx
    .select()
    .from(connection)
    .where(hostWhere(w.organizationId, id))
    .for("update");
  if (!row) throw notFound("connection");
  return row;
}
const unique = (e: unknown): never => {
  if ((e as { cause?: { code?: string } }).cause?.code === "23505")
    throw new ShiftError("conflict", "Choose a different connection name.");
  throw e;
};
export function saveConnection(hub: Hub, p: Principal, input: Input, id?: string) {
  const config = { ...input.config, baseUrl: webBase(input.config.baseUrl) };
  if (
    input.kind === "gitlab" &&
    input.webhookSecret &&
    !/^whsec_[A-Za-z0-9+/_-]{22,}={0,2}$/.test(input.webhookSecret)
  )
    throw new ShiftError(
      "invalid",
      "Use the signing token GitLab generates for a webhook. It starts with whsec_.",
    );
  if (
    (config.appId || config.installationId) &&
    (input.kind !== "github" || !config.installationId || !config.appId)
  )
    throw new ShiftError("invalid", "For a GitHub App enter both the app and installation IDs.");
  return write(hub, p.organizationId, async (w) => {
    const by = await admin(w, p);
    const org = w.organizationId;
    const before = id ? await locked(w, id) : null;
    const key = id ?? newId("host");
    if (
      before &&
      (before.kind !== input.kind ||
        before.config.baseUrl !== config.baseUrl ||
        before.config.appId !== config.appId)
    )
      throw new ShiftError("invalid", "Create a new connection to change the host or app.");
    if (config.appId && input.secret) appClient(config.baseUrl, config.appId, input.secret);
    const store = (purpose: string, value: string) =>
      storeSecret(w.tx, hub.config, org, purpose + ":" + key, value);
    const secretId = input.secret ? await store("host", input.secret) : before?.secretId;
    if (!secretId) throw new ShiftError("invalid", "Enter a token or GitHub App key.");
    const webhookSecretId =
      input.webhookSecret === undefined
        ? (before?.webhookSecretId ?? null)
        : input.webhookSecret
          ? await store("hook", input.webhookSecret)
          : null;
    const data = {
      name: input.name,
      kind: input.kind,
      config,
      secretId,
      webhookSecretId,
      problem: null,
    };
    const [row] = before
      ? await w.tx.update(connection).set(data).where(hostWhere(org, key)).returning()
      : await w.tx
          .insert(connection)
          .values({ ...data, organizationId: org, id: key })
          .returning();
    if (before?.secretId && secretId !== before.secretId)
      await deleteSecret(w.tx, org, before.secretId);
    if (before?.webhookSecretId && webhookSecretId !== before.webhookSecretId)
      await deleteSecret(w.tx, org, before.webhookSecretId);
    await w.audit(by, id ? "connection.update" : "connection.create", {
      kind: "connection",
      id: key,
      name: input.name,
    });
    await closeBreaker(w, "host", key);
    await w.notify("settings", key);
    return view(hub, row!);
  }).catch(unique);
}
export function removeConnection(hub: Hub, p: Principal, id: string) {
  return write(hub, p.organizationId, async (w) => {
    const by = await admin(w, p);
    const row = await locked(w, id);
    const [used] = await w.tx
      .select({ id: project.id })
      .from(project)
      .where(and(eq(project.organizationId, w.organizationId), eq(project.connectionId, id)))
      .limit(1);
    if (used)
      throw new ShiftError(
        "conflict",
        "A project still uses this connection. Disconnect it first.",
      );
    await w.tx.delete(connection).where(hostWhere(w.organizationId, id));
    for (const key of [row.secretId, row.webhookSecretId])
      if (key) await deleteSecret(w.tx, w.organizationId, key);
    await w.audit(by, "connection.delete", { kind: "connection", id });
    await w.notify("settings", id);
  });
}
export async function listRepositories(hub: Hub, p: Principal, id: string) {
  requireCan(p, "manageConnections");
  return askHost(hub, await hostRow(hub.db, p.organizationId, id));
}
/** Connects a code host for a person: what the host refuses leaves nothing behind but its reason. */
export async function connectHost(hub: Hub, p: Principal, input: Input) {
  const { id } = await saveConnection(hub, p, input);
  try {
    await listRepositories(hub, p, id);
  } catch (error) {
    await removeConnection(hub, p, id);
    throw error instanceof ShiftError ? new ShiftError("invalid", error.message) : error;
  }
  return readConnection(hub, p, id);
}
/** Asks the host now and returns the connection with what it said. */
export async function checkHost(hub: Hub, p: Principal, id: string) {
  await listRepositories(hub, p, id).catch((error: unknown) => {
    if (!(error instanceof ShiftError)) throw error;
  });
  return readConnection(hub, p, id);
}

const signState = (hub: Hub, value: string) =>
  createHmac("sha256", hub.config.SHIFT_SECRET)
    .update("github:" + value)
    .digest("base64url");
function manifestState(hub: Hub, id: string, org: string, step: string) {
  const value = [id, org, newSecret(step)].join(".");
  return value + "." + signState(hub, value);
}
export function manifestOrganization(hub: Hub, state: string) {
  const [id, org, nonce, signature, extra] = state.split(".");
  if (id && org && nonce && signature && extra === undefined) {
    const expected = Buffer.from(signState(hub, [id, org, nonce].join(".")));
    const actual = Buffer.from(signature);
    if (actual.length === expected.length && timingSafeEqual(actual, expected)) return org;
  }
  throw new ShiftError("invalid", "Start GitHub setup again.");
}

const pending = (by: string, state: string) => ({
  by,
  state: hash(state),
  until: Date.now() + 3600000,
});
export function startManifest(hub: Hub, p: Principal, input: z.output<typeof manifestInput>) {
  const baseUrl = webBase(input.baseUrl);
  return write(hub, p.organizationId, async (w) => {
    const by = await admin(w, p);
    const id = newId("host");
    const state = manifestState(hub, id, w.organizationId, "app");
    const hubUrl = hub.config.SHIFT_URL;
    // Setups somebody left before GitHub made the app hold a name and nothing else.
    await w.tx
      .delete(connection)
      .where(
        and(
          eq(connection.organizationId, w.organizationId),
          eq(connection.kind, "github"),
          isNull(connection.secretId),
        ),
      );
    await w.tx.insert(connection).values({
      id,
      organizationId: w.organizationId,
      name: input.name,
      kind: "github",
      config: { baseUrl, ...pending(by.id, state) },
      problem: "Complete GitHub App setup.",
    });
    await w.audit(by, "connection.manifest", { kind: "connection", id });
    return {
      id,
      ...manifestForm(baseUrl, hubUrl, webhook(hub, w.organizationId, id), input, state),
    };
  }).catch(unique);
}
/** For an app that was made and not installed: where on GitHub that goes on. */
export function resumeManifest(hub: Hub, p: Principal, id: string) {
  return write(hub, p.organizationId, async (w) => {
    const by = await admin(w, p);
    const row = await locked(w, id);
    const { baseUrl, appId, installationId } = hostConfig.parse(row.config);
    const { slug } = row.config;
    if (!appId || installationId || typeof slug !== "string")
      throw new ShiftError("conflict", "This connection has nothing left to install.");
    const state = manifestState(hub, id, w.organizationId, "install");
    await w.tx
      .update(connection)
      .set({ config: { baseUrl, appId, slug, ...pending(by.id, state) } })
      .where(hostWhere(w.organizationId, id));
    return { url: `${baseUrl}/apps/${slug}/installations/new?state=${state}` };
  });
}
export async function finishManifest(
  hub: Hub,
  p: Principal,
  state: string,
  step: { code: string } | { installationId: string },
) {
  requireCan(p, "manageConnections");
  const id = state.split(".")[0]!;
  const verify = (r: Row) => {
    if (
      r.kind !== "github" ||
      r.config.state !== hash(state) ||
      r.config.by !== actor(p).id ||
      Number(r.config.until) < Date.now()
    )
      throw new ShiftError("invalid", "Setup expired. Start the GitHub App setup again.");
  };
  const row = await hostRow(hub.db, p.organizationId, id);
  verify(row);
  const { baseUrl, appId } = hostConfig.parse(row.config);
  const app = "code" in step && !appId ? await exchangeManifest(baseUrl, step.code) : null;
  if (!app) {
    if (!appId || !row.secretId || !("installationId" in step)) throw notFound("setup");
    const key = await readSecret(hub.db, hub.config, p.organizationId, "host:" + id, row.secretId);
    await verifyInstallation(baseUrl, appId, key, step.installationId);
  }
  return write(hub, p.organizationId, async (w) => {
    const by = await admin(w, p);
    verify(await locked(w, id));
    const org = w.organizationId;
    if (app) {
      const next = manifestState(hub, id, org, "install");
      await w.tx
        .update(connection)
        .set({
          config: { baseUrl, appId: app.appId, slug: app.slug, ...pending(by.id, next) },
          secretId: await storeSecret(w.tx, hub.config, org, "host:" + id, app.privateKey),
          webhookSecretId: app.webhookSecret
            ? await storeSecret(w.tx, hub.config, org, "hook:" + id, app.webhookSecret)
            : null,
          problem: "Install the GitHub App.",
        })
        .where(hostWhere(org, id));
      return app.installUrl + next;
    }
    if (!("installationId" in step)) throw notFound("installation");
    await w.tx
      .update(connection)
      .set({
        config: { baseUrl, appId, installationId: step.installationId, slug: row.config.slug },
        problem: null,
      })
      .where(hostWhere(org, id));
    await w.audit(by, "connection.create", { kind: "connection", id });
    await w.notify("settings", id);
    return hub.config.SHIFT_URL;
  });
}
