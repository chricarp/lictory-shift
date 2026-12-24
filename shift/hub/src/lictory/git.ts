import { type Hub } from "../domain/core.ts";
import { gitCredential } from "../hosts/credentials.ts";
import { gitTicket, proxyGit } from "../hosts/git.ts";
import { boundTo, sessionGit } from "./sessions.ts";

// A Lictory git grant can outlive both leases. Keep it on the hub and give the
// supervisor a ticket for just one service on the current upstream assignment.
export function ticket(hub: Hub, org: string, attemptId: string, purpose: "read" | "publish") {
  return gitTicket(hub, org, "lictory:" + attemptId, attemptId, purpose);
}

/** Where sessions without a repository work: one empty commit, the same for everyone, and nothing is ever pushed. */
export const nowhere = (hub: Pick<Hub, "config">) =>
  `${hub.config.SHIFT_URL}/api/v1/lictory/nowhere.git`;
const START = "8ab5e2679dd20f5109f0e02358f787233ba013ee";
const PACK = Buffer.from(
  // That commit and its empty tree.
  "UEFDSwAAAAIAAAAClAt4nJ2MSwrCMBBA9znF7AUZw2SagIgHcNcT5DOhgdZAOgreXsUb+DYP3uLpEAFK3rqSmWxOLClEZBRHqfrCwXpfkwgFJBMfuvQBt5a1jxfMS6sK5/2r6/qLx3Z/xrWVC5wmnqx1jAgH/GBy37amKn8PzKxxqHkDNE44dCB4nAMAAAAAAUYiVqEaQlbllif0/2DjpP9CqmXT",
  "base64",
);
const line = (text: string) => (text.length + 4).toString(16).padStart(4, "0") + text;
function serveNowhere(req: Request) {
  const asks = req.method === "GET";
  const type = asks ? "advertisement" : "result";
  const body = asks
    ? line("# service=git-upload-pack\n") +
      "0000" +
      line(`${START} HEAD\0symref=HEAD:refs/heads/main agent=lictory-shift\n`) +
      line(`${START} refs/heads/main\n`) +
      "0000"
    : Buffer.concat([Buffer.from(line("NAK\n")), PACK]);
  return new Response(body, {
    headers: {
      "Content-Type": `application/x-git-upload-pack-${type}`,
      "Cache-Control": "no-store",
    },
  });
}

export async function serveRepository(hub: Hub, org: string, attemptId: string, req: Request) {
  return proxyGit(hub, org, "lictory:" + attemptId, req, async (id, purpose) => {
    const bound = id === attemptId ? await boundTo(hub, org, attemptId) : null;
    if (!bound || (bound.job.readOnly && purpose === "publish")) return null;
    if (bound.project.cloneUrl === nowhere(hub)) return serveNowhere(req);
    const credential = bound.session.gitId
      ? await sessionGit(hub, bound.session)
      : await gitCredential(hub, bound.project, purpose);
    const authorization = credential
      ? "Basic " + Buffer.from(credential.username + ":" + credential.password).toString("base64")
      : undefined;
    const clone = bound.project.cloneUrl.replace(/\/$/, "");
    return {
      jobId: bound.job.id,
      branch: bound.job.branch,
      remote: { authorization, url: clone.endsWith(".git") ? clone : clone + ".git" },
    };
  });
}
