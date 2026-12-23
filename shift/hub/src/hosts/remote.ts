import type { ProjectInput } from "@lictory/shift-contracts";
import { can, type Principal } from "../domain/access.ts";
import { ShiftError, type Hub } from "../domain/core.ts";
import { send as sendGuarded, UpstreamError } from "../gateway/upstream.ts";
import { gitCredential } from "./credentials.ts";
import { send } from "./http.ts";

type Repository = ProjectInput["repository"];
const wrong = (text: string) => new ShiftError("invalid", text);
const ASK_MS = 20_000;
/** Refs are listed in full, and a few repositories have a great many. */
const LIMIT = 32_000_000;

type Answer = { status: number; location?: string | undefined; body: AsyncIterable<Uint8Array> };
async function ask(hub: Hub, p: Principal, r: Repository): Promise<Answer> {
  const url = `${r.cloneUrl.replace(/\/+$/, "")}/info/refs?service=git-upload-pack`;
  const signal = AbortSignal.timeout(ASK_MS);
  const credential = await gitCredential(
    hub,
    { ...r, organizationId: p.organizationId, repository: r.fullName },
    "read",
  );
  if (credential) {
    const basic = Buffer.from(`${credential.username}:${credential.password}`).toString("base64");
    const answer = await send(url, { headers: { authorization: `Basic ${basic}` }, signal });
    return { status: answer.status, body: answer.body! };
  }
  try {
    // Whoever may not connect code hosts cannot use the hub to look around in its network either.
    const target = { url, headers: {}, publicOnly: !can(p, "manageConnections") };
    const answer = await sendGuarded(target, { method: "GET" }, signal);
    return { status: answer.statusCode!, location: answer.headers.location, body: answer };
  } catch (error) {
    if (error instanceof ShiftError)
      throw wrong("This address is inside your network. Ask an administrator to add the project.");
    const why = error instanceof UpstreamError ? error.message : "It did not answer in time.";
    throw wrong(`The hub cannot reach ${new URL(url).host}. ${why}`);
  }
}

async function* whole(body: Answer["body"]) {
  try {
    yield* body;
  } catch {
    throw wrong("The repository stopped answering. Try again.");
  }
}

/**
 * Asks the repository itself, as git does: it is there, readable, and has the branch. Without one
 * named, it is the branch the repository calls its default.
 */
export async function seen(hub: Hub, p: Principal, r: Repository, moved = false) {
  // Only for developing Shift, and nothing the hub should open.
  if (r.cloneUrl.startsWith("file:")) return r;
  const { status, location, body } = await ask(hub, p, r);
  const suffix = "/info/refs?service=git-upload-pack";
  if (status !== 200) {
    for await (const _ of body) break;
    const next = status > 300 && status < 400 && location && URL.parse(location, r.cloneUrl);
    // A host's longer or newer name for the same thing, such as one with .git at the end.
    if (next && !moved && next.origin === new URL(r.cloneUrl).origin && next.href.endsWith(suffix))
      return seen(hub, p, { ...r, cloneUrl: next.href.slice(0, -suffix.length) }, true);
    if (next) throw wrong(`This repository moved. Use ${next.href.split("/info/refs")[0]}.`);
    throw wrong(
      [401, 403, 404].includes(status)
        ? "There is no public repository at this address. Check it, or connect the code host of a private one."
        : `${new URL(r.cloneUrl).host} answered HTTP ${status}. Try again, or check the address.`,
    );
  }
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  let branch = r.defaultBranch;
  let git = false;
  let commits = false;
  for await (const part of whole(body)) {
    size += part.length;
    text += decoder.decode(part, { stream: true });
    git ||= text.startsWith("001e# service=git-upload-pack\n");
    if (!git && text.length > 30) break;
    commits ||= / refs\/heads\//.test(text);
    branch ??= /[ \0]symref=HEAD:refs\/heads\/(\S+)/.exec(text)?.[1];
    if ((branch && text.includes(` refs/heads/${branch}\n`)) || size > LIMIT)
      return { ...r, defaultBranch: branch! };
    // The rest of a line may come with the next part, and the first line says the default.
    if (branch) text = text.slice(-1000);
  }
  if (!git) throw wrong("No git repository answers at this address. Check it.");
  if (!commits) throw wrong("This repository is empty. Push a first commit, then add it.");
  throw wrong(
    r.defaultBranch
      ? `The repository has no branch ${r.defaultBranch}.`
      : "The repository does not say which branch is its default. Name one.",
  );
}
