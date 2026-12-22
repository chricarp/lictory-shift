import { executionAuthorized } from "../domain/leases.ts";
import { requireOwnCredential } from "../domain/model-access.ts";
import { liveAttemptStates } from "@lictory/shift-contracts";
import { and, eq, gt, inArray, isNotNull, like, lt, ne, sql } from "drizzle-orm";
import { getDomain } from "tldts";
import { sessionPerson } from "../auth/principal.ts";
import { session, verification } from "../db/auth-schema.ts";
import type { Executor } from "../db/client.ts";
import { attempt, job } from "../db/schema.ts";
import { actor, refresh, requireProject, type Principal } from "../domain/access.ts";
import { hash, newSecret, notFound, ShiftError, write, type Hub } from "../domain/core.ts";

const refused = () => new ShiftError("unauthenticated", "Open the workspace again from the job.");
const now = sql`clock_timestamp()`;

export function origin(hub: Hub, jobId: string) {
  const console = new URL(hub.config.SHIFT_URL);
  const domain = hub.config.SHIFT_WORKSPACE_DOMAIN;
  if (
    !domain ||
    !/^[a-z0-9.-]+$/.test(domain) ||
    (console.protocol !== "https:" && domain !== "localhost")
  )
    throw new ShiftError(
      "unavailable",
      "Live workspaces are off. Set SHIFT_WORKSPACE_DOMAIN and use HTTPS, or localhost for development.",
    );
  // Whoever serves one host of a site can set cookies for all of it, so an agent could replace or
  // push out the console's. Browsers draw the line with the same list.
  const site = getDomain(console.hostname, { allowPrivateDomains: true });
  if (site && site === getDomain("job." + domain, { allowPrivateDomains: true }))
    throw new ShiftError(
      "unavailable",
      `Live workspaces are off. SHIFT_WORKSPACE_DOMAIN must be outside ${site}, the console's own domain.`,
    );
  const workspace = new URL(console.origin);
  workspace.hostname = jobId + "." + domain;
  if (workspace.hostname !== jobId + "." + domain || workspace.hostname === console.hostname)
    throw refused();
  return workspace.origin;
}

export async function live(db: Executor, p: Principal, id: string) {
  const [row] = await db
    .select({
      projectId: job.projectId,
      generation: job.generation,
      profileId: job.profileId,
      organizationId: job.organizationId,
    })
    .from(job)
    .where(
      and(
        eq(job.organizationId, p.organizationId),
        eq(job.id, id),
        // Its verdict lets a change merge. Nobody writes it for the reviewing agent.
        ne(job.sourceKind, "review"),
        executionAuthorized,
      ),
    );
  if (!row) throw notFound("job");
  await requireProject(db, p, row.projectId, "openWorkspace");
  await requireOwnCredential(db, row, actor(p));
  const [held] = await db
    .select({ attemptId: attempt.id, nodeId: attempt.nodeId })
    .from(attempt)
    .where(
      and(
        eq(attempt.organizationId, p.organizationId),
        eq(attempt.jobId, id),
        eq(attempt.generation, row.generation),
        inArray(attempt.state, [...liveAttemptStates]),
        isNotNull(attempt.startedAt),
        gt(attempt.leaseExpiresAt, now),
        gt(attempt.deadline, now),
      ),
    );
  if (!held)
    throw new ShiftError(
      "conflict",
      "There is no live workspace. Open it when the job is running.",
    );
  return held;
}

// Like the sign-in flow, store only a digest of each bearer credential. A verification is
// independent of tenant context until looked up, and names the exact session that issued it.
type Binding = {
  organizationId: string;
  userId: string;
  sessionId: string;
  jobId: string;
  attemptId: string;
};
type Kind = "ticket" | "entry" | "browser";
const key = (kind: Kind, secret: string) => "workspace:" + kind + ":" + hash(secret);
async function issue(db: Executor, kind: Kind, binding: Binding) {
  const secret = newSecret("ws");
  const id = key(kind, secret);
  await db.insert(verification).values({
    id,
    identifier: id,
    value: JSON.stringify(binding),
    expiresAt:
      kind === "browser" ? sql`now()+interval '8 hours'` : sql`now()+interval '60 seconds'`,
  });
  return secret;
}
async function lookup(db: Executor, kind: Kind, secret: string) {
  const [row] = await db
    .select({ value: verification.value })
    .from(verification)
    .where(and(eq(verification.id, key(kind, secret)), gt(verification.expiresAt, now)));
  if (!row) throw refused();
  return JSON.parse(row.value) as Binding;
}
export async function ticket(hub: Hub, principal: Principal, sessionId: string, jobId: string) {
  return write(hub, principal.organizationId, async ({ tx }) => {
    const person = await refresh(tx, principal);
    if (person.kind !== "person" || person.token) throw refused();
    const { attemptId } = await live(tx, person, jobId);
    const host = origin(hub, jobId);
    await tx
      .delete(verification)
      .where(and(like(verification.id, "workspace:%"), lt(verification.expiresAt, now)));
    const secret = await issue(tx, "ticket", {
      organizationId: person.organizationId,
      userId: person.userId,
      sessionId,
      jobId,
      attemptId,
    });
    return { url: host + "/_shift/open#" + secret };
  });
}
export async function authorize(hub: Hub, jobId: string, secret: string, kind: Kind = "browser") {
  const binding = await lookup(hub.db, kind, secret);
  if (binding.jobId !== jobId) throw refused();
  const [current] = await hub.db
    .select({ bound: session.activeOrganizationId })
    .from(session)
    .where(
      and(
        eq(session.id, binding.sessionId),
        eq(session.userId, binding.userId),
        gt(session.expiresAt, now),
      ),
    );
  if (!current) throw refused();
  const person = await sessionPerson(hub, binding.userId, current.bound, binding.organizationId);
  if (!person) throw refused();
  const held = await live(hub.db, person, jobId);
  if (held.attemptId !== binding.attemptId) throw refused();
  return { person, binding, ...held };
}

// Only the console can compare the ticket with the browser's real login. It exchanges
// the fragment for a single-use form POST to the job host. Neither secret goes in logs.
export async function exchange(
  hub: Hub,
  jobId: string,
  secret: string,
  kind: "ticket" | "entry",
  sessionId?: string,
) {
  const { person, binding } = await authorize(hub, jobId, secret, kind);
  if (kind === "ticket" && binding.sessionId !== sessionId) throw refused();
  return write(hub, person.organizationId, async (w) => {
    const current = await refresh(w.tx, person);
    if ((await live(w.tx, current, jobId)).attemptId !== binding.attemptId) throw refused();
    const used = await w.tx
      .delete(verification)
      .where(and(eq(verification.id, key(kind, secret)), gt(verification.expiresAt, now)))
      .returning({ id: verification.id });
    if (!used.length) throw refused();
    if (kind === "entry")
      await w.audit(
        actor(current),
        "workspace.opened",
        { kind: "job", id: jobId },
        { attemptId: binding.attemptId },
      );
    return issue(w.tx, kind === "ticket" ? "entry" : "browser", binding);
  });
}
