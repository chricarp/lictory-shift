import { hostConfig } from "@lictory/shift-contracts/hosts";
import { and, eq, ne, sql } from "drizzle-orm";
import type { Executor } from "../db/client.ts";
import { connection, breaker } from "../db/schema.ts";
import type { ProjectRow } from "../domain/access.ts";
import { notFound, ShiftError, write, type Hub } from "../domain/core.ts";
import { reportFailure } from "../domain/breaker.ts";
import { readSecret } from "../domain/secrets.ts";
import {
  appClient,
  github,
  githubClient,
  githubRepositories,
  installationToken,
  permissions,
} from "./github.ts";
import { gitlab, gitlabClient, gitlabRepositories } from "./gitlab.ts";
import { webBase, HostError } from "./http.ts";
import type { Host, Repository } from "./port.ts";

export const hostWhere = (org: string, id: string) =>
  and(eq(connection.organizationId, org), eq(connection.id, id), ne(connection.kind, "lictory"));
export async function hostRow(db: Executor, org: string, id: string) {
  const [row] = await db.select().from(connection).where(hostWhere(org, id));
  if (!row) throw notFound("connection");
  return row;
}
type Row = typeof connection.$inferSelect;
export function validateRepository(row: Row, repo: string, url: string) {
  const base = webBase(hostConfig.parse(row.config).baseUrl);
  const parts = repo.split("/");
  if (
    !row.secretId ||
    parts.length < 2 ||
    (row.kind === "github" && parts.length !== 2) ||
    parts.some((p) => !/^[-\w.]+$/.test(p) || p === "." || p === "..") ||
    ![base + "/" + repo, base + "/" + repo + ".git"].includes(url)
  )
    throw new ShiftError(
      "invalid",
      "Choose a repository from this connection and use its exact clone address.",
    );
}
const installations = new Map<string, ReturnType<typeof installationToken>>();
async function cachedToken(
  row: Row,
  base: string,
  appId: string,
  secret: string,
  id: string,
  repo: string | null,
  access: Record<string, string>,
) {
  const key = JSON.stringify([
    row.organizationId,
    row.id,
    row.secretId,
    base,
    appId,
    id,
    repo,
    access,
  ]);
  const prior = installations.get(key);
  if (prior && Date.parse((await prior).expiresAt) > Date.now() + 60_000) return prior;
  const token = installationToken(appClient(base, appId, secret), id, repo, access);
  if (installations.size >= 500) installations.delete(installations.keys().next().value!);
  installations.set(key, token);
  try {
    return await token;
  } catch (error) {
    installations.delete(key);
    throw error;
  }
}
export async function pauseHost(hub: Hub, org: string, key: string, error: unknown) {
  if (!(error instanceof HostError) || !error.retryAfter) return;
  await write(hub, org, async (w) => {
    await reportFailure(
      w.tx,
      hub.config,
      { organizationId: org, key, kind: "host" },
      {
        cause: "rate_limit",
        text: error.message,
        until: new Date(Date.now() + error.retryAfter * 1000),
      },
    );
    await w.notify("settings", key);
  });
}
async function auth(hub: Hub, row: Row, repo: string | null, access: Record<string, string>) {
  const [hold] = await hub.db
    .select({
      seconds: sql<number>`ceil(extract(epoch from ${breaker.until}-clock_timestamp()))::int`,
    })
    .from(breaker)
    .where(
      and(
        eq(breaker.organizationId, row.organizationId),
        eq(breaker.kind, "host"),
        eq(breaker.key, row.id),
        eq(breaker.cause, "rate_limit"),
      ),
    );
  if (hold && hold.seconds > 0) throw new HostError(429, hold.seconds);
  if (hold)
    await write(hub, row.organizationId, async (w) => {
      const [expired] = await w.tx
        .delete(breaker)
        .where(
          and(
            eq(breaker.organizationId, row.organizationId),
            eq(breaker.kind, "host"),
            eq(breaker.key, row.id),
            eq(breaker.cause, "rate_limit"),
            sql`${breaker.until}<=clock_timestamp()`,
          ),
        )
        .returning({ key: breaker.key });
      if (expired) await w.notify("work", row.id);
    });
  if (!row.secretId) throw new ShiftError("invalid", "Finish connecting the code host.");
  const secret = await readSecret(
    hub.db,
    hub.config,
    row.organizationId,
    "host:" + row.id,
    row.secretId,
  );
  const { baseUrl, appId, installationId } = hostConfig.parse(row.config);
  const base = webBase(baseUrl);
  if (appId && !installationId)
    throw new ShiftError("invalid", "Install the GitHub App and add its installation ID.");
  const credential = appId
    ? await cachedToken(row, base, appId, secret, installationId!, repo, access)
    : {
        username: row.kind === "github" ? "x-access-token" : "oauth2",
        password: secret,
        expiresAt: null,
      };
  return { base, credential };
}
export async function repositories(hub: Hub, row: Row): Promise<Repository[]> {
  const { base, credential } = await auth(hub, row, null, { metadata: "read" });
  return row.kind === "github"
    ? githubRepositories(githubClient(base, credential.password), !!row.config.appId)
    : gitlabRepositories(gitlabClient(base, credential.password));
}
type Target = Pick<ProjectRow, "organizationId" | "connectionId" | "repository" | "cloneUrl">;
async function forProject(hub: Hub, p: Target, access: Record<string, string>) {
  const row = await hostRow(hub.db, p.organizationId, p.connectionId!);
  validateRepository(row, p.repository, p.cloneUrl);
  return {
    kind: row.kind,
    slug: typeof row.config.slug === "string" ? row.config.slug : undefined,
    ...(await auth(hub, row, p.repository, access)),
  };
}
export async function codeHost(
  hub: Hub,
  p: ProjectRow,
  operation: "publish" | "observe" | "merge" | "intake" | "comment" | "runs" | "rerun",
): Promise<Host> {
  const access: Record<string, string> = {};
  // Its own token: an app that may not do this can still read.
  if (operation === "rerun") access.actions = "write";
  if (operation === "runs")
    Object.assign(access, { actions: "read", checks: "read", statuses: "read", contents: "read" });
  if (operation === "observe" || operation === "merge")
    Object.assign(access, {
      checks: permissions.checks,
      actions: "read",
      issues: "read",
      statuses: permissions.statuses,
      contents: "read",
      pull_requests: "read",
    });
  if (operation === "publish" || operation === "merge") access.pull_requests = "write";
  if (operation === "merge") access.contents = "write";
  if (operation === "intake" || operation === "comment")
    access.issues = access.pull_requests = operation === "intake" ? "read" : "write";
  const { kind, base, credential, slug } = await forProject(hub, p, access);
  return kind === "github"
    ? github(githubClient(base, credential.password), p.repository, slug)
    : gitlab(gitlabClient(base, credential.password), p.repository);
}
export async function gitCredential(hub: Hub, p: Target, purpose: "read" | "publish") {
  if (!p.connectionId) return null;
  return (await forProject(hub, p, { contents: purpose === "read" ? "read" : "write" })).credential;
}
