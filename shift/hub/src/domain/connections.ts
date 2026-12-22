import { createHmac, timingSafeEqual } from "node:crypto";
import { hostConfig, type hostInput, type manifestInput } from "@lictory/shift-contracts/hosts";
import { and, eq, ne } from "drizzle-orm";
import type { z } from "zod";
import { connection, project } from "../db/schema.ts";
import { hostRow, hostWhere, repositories } from "../hosts/credentials.ts";
import { appClient, exchangeManifest, manifestForm, verifyInstallation } from "../hosts/github.ts";
import { webBase } from "../hosts/http.ts";
import { actor, refresh, requireCan, type Principal } from "./access.ts";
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
    .where(and(eq(connection.organizationId, p.organizationId), ne(connection.kind, "lictory")))
    .orderBy(connection.name);
  return rows.map((row) => view(hub, row));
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
      "Use a GitLab webhook signing secret, or omit it to use polling.",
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
  const row = await hostRow(hub.db, p.organizationId, id);
  const record = async (problem: string | null) =>
    write(hub, p.organizationId, async (w) => {
      await admin(w, p);
      const current = await locked(w, id);
      if (current.secretId !== row.secretId || current.problem === problem) return;
      await w.tx.update(connection).set({ problem }).where(hostWhere(w.organizationId, id));
      await w.notify("settings", id);
    });
  try {
    const rows = await repositories(hub, row);
    await record(null);
    return rows;
  } catch (error) {
    await record(error instanceof ShiftError ? error.message : "Check the connection and retry.");
    throw error;
  }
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
          config: { baseUrl, appId: app.appId, ...pending(by.id, next) },
          secretId: await storeSecret(w.tx, hub.config, org, "host:" + id, app.privateKey),
          webhookSecretId: await storeSecret(
            w.tx,
            hub.config,
            org,
            "hook:" + id,
            app.webhookSecret,
          ),
          problem: "Install the GitHub App.",
        })
        .where(hostWhere(org, id));
      return app.installUrl + next;
    }
    if (!("installationId" in step)) throw notFound("installation");
    await w.tx
      .update(connection)
      .set({ config: { baseUrl, appId, installationId: step.installationId }, problem: null })
      .where(hostWhere(org, id));
    await w.audit(by, "connection.create", { kind: "connection", id });
    await w.notify("settings", id);
    return hub.config.SHIFT_URL;
  });
}
