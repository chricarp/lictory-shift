import { createHmac } from "node:crypto";
import { liveAttemptStates } from "@lictory/shift-contracts";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { attempt, job, project } from "../db/schema.ts";
import type { ProjectRow } from "../domain/access.ts";
import { sameHash, ShiftError, type Hub } from "../domain/core.ts";
import { codeHost, gitCredential } from "./credentials.ts";
import { boundedText, HostError, invalidResponse, send } from "./http.ts";
import { readLfs, serveLfs } from "./lfs.ts";

type Purpose = "read" | "publish";
const signature = (hub: Hub, org: string, id: string, value: string) =>
  createHmac("sha256", hub.config.SHIFT_SECRET)
    .update(JSON.stringify(["shift-git", org, id, value]))
    .digest("hex");

// A static project/group token cannot be narrowed. Only the hub uses it, even for Git.
// The supervisor gets a credential bound to one live attempt, one repository and one service.
export function leaseCredential(hub: Hub, p: ProjectRow, attemptId: string, purpose: Purpose) {
  if (!p.connectionId) return null;
  return gitTicket(hub, p.organizationId, p.id, attemptId, purpose);
}
export function gitTicket(hub: Hub, org: string, id: string, attemptId: string, purpose: Purpose) {
  const expires = Date.now() + 5 * 60000;
  const value = [attemptId, purpose, expires].join(".");
  return {
    username: "shift",
    password: value + "." + signature(hub, org, id, value),
    expiresAt: new Date(expires).toISOString(),
  };
}
async function upstream(hub: Hub, p: ProjectRow, purpose: Purpose) {
  const credential = await gitCredential(hub, p, purpose);
  if (!credential) throw invalidResponse();
  const authorization =
    "Basic " + Buffer.from(credential.username + ":" + credential.password).toString("base64");
  return { authorization, url: p.cloneUrl.endsWith(".git") ? p.cloneUrl : p.cloneUrl + ".git" };
}
const refusedPush = () => new Response("Shift takes only this job's branch.\n", { status: 403 });
/** A large repository takes its time, as its large files do. */
const gitTimeout = (req: Request, info: boolean) =>
  AbortSignal.any([req.signal, AbortSignal.timeout(info ? 60_000 : 3_600_000)]);
/**
 * What a push may change, and never delete: its job's branch and checkpoints. Whoever takes a node's credential gets no
 * further. Reads the commands ahead of the pack and returns the whole body again, or null.
 */
async function pushOf(row: Omit<Binding, "remote">, req: Request) {
  const allowed = (ref: string) =>
    ref === `refs/heads/${row.branch}` || ref.startsWith(`refs/lictory-shift/${row.jobId}/`);
  if (!req.body || req.headers.has("content-encoding")) return null;
  const parts = req.body.values();
  let head = Buffer.alloc(0);
  let at = 0;
  for (;;) {
    const length = head.toString("latin1", at, at + 4);
    if (length === "0000") break;
    const size = Number.parseInt(length, 16);
    if (length.length === 4 && !(size > 4 && at + size <= 65536)) return null;
    if (length.length < 4 || head.length < at + size) {
      const next = await parts.next();
      if (next.done) return null;
      head = Buffer.concat([head, next.value]);
      continue;
    }
    const line = head
      .toString("utf8", at + 4, at + size)
      .split("\0")[0]!
      .replace(/\n$/, "");
    const [, old, sha, ref] = line.match(/^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) (.+)$/) ?? [];
    // Nothing a job does deletes a branch. The hub removes old checkpoints itself.
    if (ref ? !allowed(ref) || /^0+$/.test(sha!) : !/^shallow [0-9a-f]{40,64}$/.test(line))
      return null;
    if (
      ref === `refs/heads/${row.branch}` &&
      row.mayPush &&
      (/^0+$/.test(old!) || !(await row.mayPush(old!)))
    )
      return null;
    at += size;
  }
  return (async function* () {
    yield head;
    yield* parts;
  })();
}
export async function serveGit(hub: Hub, org: string, id: string, req: Request) {
  return proxyGit(hub, org, id, req, async (attemptId, purpose) => {
    const [row] = await hub.db
      .select({
        project,
        source: job.sourceKind,
        jobId: job.id,
        branch: job.branch,
        number: job.sourceKey,
        base: job.baseBranch,
        stopping: attempt.stopping,
      })
      .from(project)
      .innerJoin(
        job,
        and(eq(job.projectId, project.id), eq(job.organizationId, org), eq(job.authority, "shift")),
      )
      .innerJoin(
        attempt,
        and(
          eq(attempt.jobId, job.id),
          eq(attempt.organizationId, org),
          eq(attempt.generation, job.generation),
        ),
      )
      .where(
        and(
          eq(project.organizationId, org),
          eq(project.id, id),
          eq(attempt.id, attemptId),
          inArray(attempt.state, [...liveAttemptStates]),
          gt(attempt.leaseExpiresAt, sql`now()`),
        ),
      );
    if (!row || !row.project.connectionId || (row.source === "review" && purpose === "publish"))
      return null;
    const remote = await upstream(hub, row.project, purpose);
    // Check the request just before forwarding the branch command. A stopped
    // attempt can still save checkpoints independently of the request.
    const mayPush = async (before: string) => {
      if (row.stopping) return false;
      const host = await codeHost(hub, row.project, "observe");
      const pull = await host.read(Number(row.number), row.branch, null);
      return pull.state === "open" && pull.base === row.base && pull.headSha === before;
    };
    return {
      jobId: row.jobId,
      branch: row.branch,
      remote,
      ...(row.source === "pull" && { mayPush }),
    };
  });
}

type Binding = {
  mayPush?: (before: string) => Promise<boolean>;
  jobId: string;
  branch: string | null;
  remote: { url: string; authorization?: string | undefined };
};
export async function proxyGit(
  hub: Hub,
  org: string,
  id: string,
  req: Request,
  resolve: (attemptId: string, purpose: Purpose) => Promise<Binding | Response | null>,
) {
  const denied = () =>
    new Response(null, { status: 401, headers: { "WWW-Authenticate": 'Basic realm="Shift"' } });
  const auth = req.headers.get("authorization")?.match(/^Basic (\S+)$/i)?.[1];
  const match =
    auth &&
    Buffer.from(auth, "base64")
      .toString()
      .match(/^shift:(([a-z0-9]+)\.(read|publish)\.(\d+))\.([a-f0-9]{64})$/);
  if (
    !match ||
    !sameHash(signature(hub, org, id, match[1]!), match[5]!) ||
    Number(match[4]) <= Date.now()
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
  if (purpose === "publish" && match[3] !== "publish") return denied();
  const binding = await resolve(match[2]!, purpose);
  if (!binding) return denied();
  if (binding instanceof Response) return binding;
  const { remote, ...row } = binding;
  if (lfs) return serveLfs(hub.config.SHIFT_URL, remote, lfs, req);
  const body = info || purpose === "read" ? req.body : await pushOf(row, req);
  if (!info && !body) return refusedPush();
  const res = await send(remote.url + (info ? "/info/refs?service=" : "/") + service, {
    method: req.method,
    headers: {
      ...(remote.authorization && { authorization: remote.authorization }),
      ...(req.headers.get("git-protocol") === "version=2" && { "git-protocol": "version=2" }),
      ...(!info &&
        req.headers.get("content-encoding") === "gzip" && { "content-encoding": "gzip" }),
      ...(!info && { "Content-Type": "application/x-" + service + "-request" }),
    },
    ...(!info && { body: body as import("undici").BodyInit, duplex: "half" as const }),
    signal: gitTimeout(req, info),
  }).catch((error) => {
    // The node has to know a no from a host that is away. A 401 would be about its own credential.
    if (!(error instanceof HostError) || error.status < 400 || error.status >= 500) throw error;
    return new Response(`${error.message}\n`, {
      status: error.status === 401 ? 403 : error.status,
      headers: { "Content-Type": "text/plain" },
    });
  });
  if (res instanceof Response) return res;
  const type = "application/x-" + service + (info ? "-advertisement" : "-result");
  if (res.headers.get("content-type") !== type) {
    await res.body?.cancel();
    throw invalidResponse();
  }
  return new Response(res.body as ReadableStream, {
    headers: { "Content-Type": type, "Cache-Control": "no-store" },
  });
}

const packet = (line: string) =>
  Buffer.byteLength(line + "0000")
    .toString(16)
    .padStart(4, "0") + line;
// Custom refs aren't branches. Use receive-pack's compare-and-delete on both hosts.
export async function deleteCheckpoints(hub: Hub, p: ProjectRow, id: string, generation: number) {
  const { url, authorization } = await upstream(hub, p, "publish");
  const adv = await send(url + "/info/refs?service=git-receive-pack", {
    headers: { authorization },
  });
  const text = await boundedText(adv);
  if (!text.includes("# service=git-receive-pack")) throw invalidResponse();
  const refs = [
    ...text.matchAll(
      /([0-9a-f]{40}|[0-9a-f]{64}) (refs\/lictory-shift\/[a-z0-9]+\/\d+\/\d+)(?=\0|\n)/g,
    ),
  ].filter(
    (m) =>
      m[2]!.startsWith("refs/lictory-shift/" + id + "/") &&
      Number(m[2]!.split("/")[3]) <= generation,
  );
  if (!refs.length) return;
  if (!text.includes("delete-refs") || !text.includes("report-status"))
    throw new ShiftError("conflict", "Enable checkpoint ref deletion on the code host.");
  const body =
    refs
      .map((m, i) =>
        packet(
          m[1] +
            " " +
            "0".repeat(m[1]!.length) +
            " " +
            m[2] +
            (i === 0 ? "\0report-status" : "") +
            "\n",
        ),
      )
      .join("") + "0000";
  const result = await send(url + "/git-receive-pack", {
    method: "POST",
    headers: { authorization, "Content-Type": "application/x-git-receive-pack-request" },
    body,
  });
  const report = await boundedText(result);
  if (!refs.every((m) => report.includes("ok " + m[2] + "\n"))) throw invalidResponse();
}
