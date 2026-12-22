import { createHmac } from "node:crypto";
import { liveAttemptStates } from "@lictory/shift-contracts";
import { and, eq, gt, inArray, isNotNull, sql } from "drizzle-orm";
import type { BodyInit } from "undici";
import { job, attempt, project, lictorySession as session } from "../db/schema.ts";
import { sameHash, type Hub } from "../domain/core.ts";
import { gitCredential } from "../hosts/credentials.ts";
import { gitTimeout, pushOf, refusedPush } from "../hosts/git.ts";
import { invalidResponse, send } from "../hosts/http.ts";
import { readLfs, serveLfs } from "../hosts/lfs.ts";
import { sessionGit } from "./sessions.ts";

// A Lictory git grant can outlive both leases. Keep it on the hub and give the
// supervisor a ticket for just one service on the current upstream assignment.
function sign(hub: Hub, org: string, attemptId: string, value: string) {
  return createHmac("sha256", hub.config.SHIFT_SECRET)
    .update(JSON.stringify(["lictory-git", org, attemptId, value]))
    .digest("hex");
}
export function ticket(hub: Hub, org: string, attemptId: string, purpose: "read" | "publish") {
  const expires = Date.now() + 5 * 60000;
  const value = purpose + "." + expires;
  return {
    username: "runner",
    password: value + "." + sign(hub, org, attemptId, value),
    expiresAt: new Date(expires).toISOString(),
  };
}

export async function serveRepository(hub: Hub, org: string, attemptId: string, req: Request) {
  const denied = () =>
    new Response(null, { status: 401, headers: { "WWW-Authenticate": 'Basic realm="Shift"' } });
  const auth = req.headers.get("authorization")?.match(/^Basic (\S+)$/i)?.[1];
  const match =
    auth &&
    Buffer.from(auth, "base64")
      .toString()
      .match(/^runner:((read|publish)\.(\d+))\.([a-f0-9]{64})$/);
  if (
    !match ||
    !sameHash(sign(hub, org, attemptId, match[1]!), match[4]!) ||
    Number(match[3]) <= Date.now()
  )
    return denied();
  const url = new URL(req.url);
  const lfs = await readLfs(req);
  const info = req.method === "GET" && url.pathname.endsWith("/info/refs");
  const service = lfs
    ? lfs.purpose === "read"
      ? "git-upload-pack"
      : "git-receive-pack"
    : info
      ? url.searchParams.get("service")
      : req.method === "POST"
        ? url.pathname.split("/").at(-1)
        : null;
  if (service !== "git-upload-pack" && service !== "git-receive-pack") return denied();
  const purpose = service === "git-upload-pack" ? "read" : "publish";
  if (purpose === "publish" && match[2] !== "publish") return denied();
  const [binding] = await hub.db
    .select({ project, session, jobId: job.id, branch: job.branch })
    .from(session)
    .innerJoin(
      job,
      and(eq(job.organizationId, org), eq(job.id, session.jobId), eq(job.authority, "lictory")),
    )
    .innerJoin(
      project,
      and(
        eq(project.id, job.projectId),
        eq(project.organizationId, org),
        eq(project.lictoryConnectionId, session.connectionId),
      ),
    )
    .innerJoin(
      attempt,
      and(
        eq(attempt.organizationId, org),
        eq(attempt.jobId, job.id),
        eq(attempt.generation, job.generation),
      ),
    )
    .where(
      and(
        eq(session.organizationId, org),
        isNotNull(session.leaseId),
        gt(session.expiresAt, sql`clock_timestamp()`),
        eq(attempt.id, attemptId),
        inArray(attempt.state, [...liveAttemptStates]),
        gt(attempt.leaseExpiresAt, sql`clock_timestamp()`),
      ),
    );
  if (!binding) return denied();
  const credential = binding.session.gitId
    ? await sessionGit(hub, binding.session)
    : await gitCredential(hub, binding.project, purpose);
  const headers: Record<string, string> = {};
  if (credential)
    headers.authorization =
      "Basic " + Buffer.from(credential.username + ":" + credential.password).toString("base64");
  if (req.headers.get("git-protocol") === "version=2") headers["git-protocol"] = "version=2";
  if (!info) {
    headers["content-type"] = "application/x-" + service + "-request";
    if (req.headers.get("content-encoding") === "gzip") headers["content-encoding"] = "gzip";
  }
  const cloneUrl = binding.project.cloneUrl.replace(/\/$/, "");
  const base = cloneUrl.endsWith(".git") ? cloneUrl : cloneUrl + ".git";
  if (lfs)
    return serveLfs(
      hub.config.SHIFT_URL,
      { url: base, authorization: headers.authorization },
      lfs,
      req,
    );
  const body = info || purpose === "read" ? req.body : await pushOf(binding, req);
  if (!info && !body) return refusedPush();
  const res = await send(base + (info ? "/info/refs?service=" : "/") + service, {
    method: req.method,
    headers,
    ...(!info && { body: body as BodyInit, duplex: "half" as const }),
    signal: gitTimeout(req, info),
  });
  const type = "application/x-" + service + (info ? "-advertisement" : "-result");
  if (res.headers.get("content-type") !== type) {
    await res.body?.cancel();
    throw invalidResponse();
  }
  return new Response(res.body as ReadableStream, {
    headers: { "Content-Type": type, "Cache-Control": "no-store" },
  });
}
