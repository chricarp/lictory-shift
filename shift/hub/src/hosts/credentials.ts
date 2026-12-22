import { hostConfig } from "@lictory/shift-contracts/hosts";
import { and, eq, ne } from "drizzle-orm";
import type { Executor } from "../db/client.ts";
import { connection } from "../db/schema.ts";
import type { ProjectRow } from "../domain/access.ts";
import { notFound, ShiftError, type Hub } from "../domain/core.ts";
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
import { webBase } from "./http.ts";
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
async function auth(hub: Hub, row: Row, repo: string | null, access: Record<string, string>) {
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
    ? await installationToken(appClient(base, appId, secret), installationId!, repo, access)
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
async function forProject(hub: Hub, p: ProjectRow, access: Record<string, string>) {
  const row = await hostRow(hub.db, p.organizationId, p.connectionId!);
  validateRepository(row, p.repository, p.cloneUrl);
  return { kind: row.kind, ...(await auth(hub, row, p.repository, access)) };
}
export async function codeHost(
  hub: Hub,
  p: ProjectRow,
  operation: "publish" | "observe" | "merge" | "intake" | "comment",
): Promise<Host> {
  const access: Record<string, string> = {};
  if (operation === "observe" || operation === "merge")
    Object.assign(access, {
      checks: permissions.checks,
      statuses: permissions.statuses,
      contents: "read",
      pull_requests: "read",
    });
  if (operation === "publish" || operation === "merge") access.pull_requests = "write";
  if (operation === "merge") access.contents = "write";
  if (operation === "intake" || operation === "comment")
    access.issues = operation === "intake" ? "read" : "write";
  const { kind, base, credential } = await forProject(hub, p, access);
  return kind === "github"
    ? github(githubClient(base, credential.password), p.repository)
    : gitlab(gitlabClient(base, credential.password), p.repository);
}
export async function gitCredential(hub: Hub, p: ProjectRow, purpose: "read" | "publish") {
  if (!p.connectionId) return null;
  return (await forProject(hub, p, { contents: purpose === "read" ? "read" : "write" })).credential;
}
