import {
  codingTools,
  ONLINE_SECONDS,
  SOON_DAYS,
  type CodingTool,
  type MachineSignIn,
  type PlanView,
  type SignInReport,
} from "@lictory/shift-contracts";
import { and, asc, eq, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { user } from "../db/auth-schema.ts";
import type { Executor } from "../db/client.ts";
import { machineSignIn, modelConnection, node } from "../db/schema.ts";
import { actor, can, refresh, type Principal } from "./access.ts";
import { notFound, own, ShiftError, write, type Hub, type Write } from "./core.ts";

// Where plans are signed in. A login is made by the vendor's own program on a machine and stays there.
// The hub knows who may open that program, passes its terminal on, and keeps what the machine says
// came of it.

type NodeRow = typeof node.$inferSelect;
type Connection = typeof modelConnection.$inferSelect;
type Row = typeof machineSignIn.$inferSelect;

const plans = (organizationId: string) =>
  and(
    eq(modelConnection.organizationId, organizationId),
    eq(modelConnection.provider, "plan"),
    isNull(modelConnection.removedAt),
  );
const signInOf = (organizationId: string, connectionId: string, nodeId?: string) =>
  and(
    eq(machineSignIn.organizationId, organizationId),
    eq(machineSignIn.connectionId, connectionId),
    nodeId ? eq(machineSignIn.nodeId, nodeId) : undefined,
  );
/** Only the person whose plan it is, signed in by themselves, or for the company's whoever manages connections. */
const maySignIn = (p: Principal, c: Pick<Connection, "ownerUserId" | "credentialKind">) =>
  !p.token &&
  p.kind === "person" &&
  (c.credentialKind === "person" ? c.ownerUserId === p.userId : can(p, "manageConnections"));
/** An administrator sees that a colleague's plan is signed in, and can end that, but not as whom. */
const maySee = (p: Principal, c: Connection) =>
  maySignIn(p, c) || (!p.token && can(p, "manageConnections"));

// ------------------------------------------------------------- for jobs

export type SignIns = (Pick<
  Row,
  "connectionId" | "nodeId" | "serial" | "state" | "until" | "leaving" | "problem"
> & { busy: boolean })[];
/** The sign-ins jobs could use, and whether one uses them. A machine gives each to one job at a time. */
export const signInsOf = (
  tx: Executor,
  organizationId: string,
  nodeId?: string,
): Promise<SignIns> =>
  tx
    .select({
      connectionId: machineSignIn.connectionId,
      nodeId: machineSignIn.nodeId,
      serial: machineSignIn.serial,
      state: machineSignIn.state,
      until: machineSignIn.until,
      leaving: machineSignIn.leaving,
      problem: machineSignIn.problem,
      busy: sql<boolean>`exists (select 1 from attempt a where a.organization_id = ${organizationId}
        and a.machine_id = "machine_sign_in"."machine_id" and a.state in ('assigned','running','waiting')
        and a.plans ? "machine_sign_in"."connection_id")`,
    })
    .from(machineSignIn)
    .where(
      and(
        eq(machineSignIn.organizationId, organizationId),
        nodeId ? eq(machineSignIn.nodeId, nodeId) : undefined,
      ),
    );
export const usable = (s: SignIns[number] | undefined) =>
  !!s && s.state === "signed_in" && !s.leaving && !(s.until && s.until.getTime() <= Date.now());
export const signInAt = (
  signIns: SignIns,
  connection: Pick<Connection, "id">,
  nodeId: string | undefined,
) => signIns.find((s) => s.connectionId === connection.id && s.nodeId === nodeId);
/** What a job on this plan waits for while none of these machines has a sign-in that works. */
export function signInWait(
  signIns: SignIns,
  { id, name }: Pick<Connection, "id" | "name">,
  nodeIds: readonly string[],
) {
  const there = signIns.filter(
    (s) => s.connectionId === id && !s.leaving && nodeIds.includes(s.nodeId),
  );
  const checking = there.find((s) => s.state === "checking");
  const text = checking
    ? (checking.problem ?? `Shift is checking the sign-in to ${name}.`)
    : there.length
      ? `The sign-in to ${name} ended. Sign in again.`
      : `Nobody is signed in to ${name} on a machine that can take this.`;
  return { on: "sign_in" as const, text, connectionId: id };
}

// --------------------------------------------------------- what a machine says

/**
 * Takes over what the machine says about its sign-ins, and returns the serials of those it has to
 * forget. The machine never adds one to a connection that is gone or another organization's.
 */
export async function reportSignIns(
  w: Write,
  by: Pick<NodeRow, "id" | "name">,
  reports: readonly SignInReport[],
): Promise<string[]> {
  const { tx, organizationId } = w;
  const before = await tx
    .select()
    .from(machineSignIn)
    .where(and(eq(machineSignIn.organizationId, organizationId), eq(machineSignIn.nodeId, by.id)));
  if (!before.length && !reports.length) return [];
  const known = new Set(
    reports.length
      ? (
          await tx
            .select({ id: modelConnection.id })
            .from(modelConnection)
            .where(
              and(
                plans(organizationId),
                inArray(
                  modelConnection.id,
                  reports.map((r) => r.connectionId),
                ),
              ),
            )
        ).map((r) => r.id)
      : [],
  );
  const forget: string[] = [];
  const changed = new Set<string>();
  const now = new Map(reports.map((r) => [r.connectionId, r]));
  for (const report of now.values()) {
    const { connectionId, serial } = report;
    const row = before.find((b) => b.connectionId === connectionId);
    const same = row?.serial === serial;
    if (!known.has(connectionId) || (same && row.leaving)) {
      forget.push(serial);
      continue;
    }
    // The vendor refused it in a job, and the machine may not know yet.
    if (same && row.state === "ended" && report.state !== "ended") continue;
    const next = {
      serial,
      state: report.state,
      account: report.account,
      until: report.until ? new Date(report.until) : null,
      problem: report.problem,
      checkedAt: report.checkedAt ? new Date(report.checkedAt) : null,
      leaving: false,
    };
    if (same && Object.entries(next).every(([k, v]) => String(row[k as keyof Row]) === String(v)))
      continue;
    await tx
      .insert(machineSignIn)
      .values({ organizationId, connectionId, nodeId: by.id, ...next })
      .onConflictDoUpdate({
        target: [machineSignIn.connectionId, machineSignIn.nodeId],
        set: next,
      });
    if (
      !same ||
      row.state !== next.state ||
      row.problem !== next.problem ||
      String(row.until) !== String(next.until)
    )
      changed.add(connectionId);
    if (!same)
      await w.audit(
        { kind: "machine", id: by.id, name: by.name },
        "machine.signed_in",
        { kind: "model_connection", id: connectionId },
        {},
      );
  }
  for (const { connectionId } of before)
    if (!now.has(connectionId)) {
      await tx.delete(machineSignIn).where(signInOf(organizationId, connectionId, by.id));
      changed.add(connectionId);
    }
  for (const id of changed) await told(w, id, by.id);
  return forget;
}
/** Clients read again, and the machine itself looks for jobs that waited: "work" may wake another one. */
async function told(w: Write, connectionId: string, nodeId: string) {
  await w.notify("settings", connectionId);
  await w.notify("node", nodeId);
}
/** Its vendor refused it in a job. Only a person can sign in again. */
export async function endSignIn(w: Write, nodeId: string, connectionId: string, problem: string) {
  const [ended] = await w.tx
    .update(machineSignIn)
    .set({ state: "ended", problem: problem.slice(0, 300), checkedAt: sql`now()` })
    .where(and(signInOf(w.organizationId, connectionId, nodeId), ne(machineSignIn.state, "ended")))
    .returning({ id: machineSignIn.connectionId });
  if (ended) await told(w, connectionId, nodeId);
}
/** For the command on the machine itself. */
export async function plansFor(hub: Hub, by: NodeRow) {
  const rows = await hub.db
    .select({
      id: modelConnection.id,
      name: modelConnection.name,
      tool: modelConnection.codingTool,
    })
    .from(modelConnection)
    .where(plans(by.organizationId))
    .orderBy(asc(modelConnection.name));
  return rows.map(({ tool, ...r }) => ({ ...r, tool: tool! }));
}

// --------------------------------------------------------------- for people

const week = SOON_DAYS * 86_400_000;
export const endsSoon = (s: Pick<Row, "state" | "until">, now = Date.now()) =>
  s.state === "signed_in" && !!s.until && s.until.getTime() < now + week;
/** What a person has to do something about: it ended, or will within a week. */
export const needsSignIn = sql`(${machineSignIn.leaving} = false and (${machineSignIn.state} = 'ended'
  or ${machineSignIn.until} < now() + make_interval(days => ${SOON_DAYS})))`;

/** Sign-ins somebody has to renew, for whoever may: `where` says whose. */
export const troubledSignIns = (tx: Executor, organizationId: string, where: SQL | undefined) =>
  tx
    .select({
      connectionId: modelConnection.id,
      name: modelConnection.name,
      nodeId: node.id,
      machine: node.name,
      until: machineSignIn.until,
      ended: sql<boolean>`(${machineSignIn.state} = 'ended' or coalesce(${machineSignIn.until} <= now(), false))`,
    })
    .from(machineSignIn)
    .innerJoin(modelConnection, own(modelConnection, organizationId, machineSignIn.connectionId))
    .innerJoin(node, own(node, organizationId, machineSignIn.nodeId))
    .where(
      and(
        eq(machineSignIn.organizationId, organizationId),
        isNull(modelConnection.removedAt),
        eq(modelConnection.enabled, true),
        ne(node.state, "removed"),
        needsSignIn,
        where,
      ),
    )
    .orderBy(asc(modelConnection.name), asc(node.name));
/** What a person reads about one of them. */
export const troubleText = ({ until, ended }: { until: Date | null; ended: boolean }) => {
  if (ended) return "Signed out";
  const days = Math.ceil((until!.getTime() - Date.now()) / 86_400_000);
  return days < 2 ? "Sign-in ends tomorrow" : `Sign-in ends in ${days} days`;
};
/** Whose sign-ins this person has to renew. */
export const theirs = (p: Extract<Principal, { kind: "person" }>) =>
  or(
    eq(modelConnection.ownerUserId, p.userId),
    can(p, "manageConnections") ? isNull(modelConnection.ownerUserId) : undefined,
  );

export async function listPlans(hub: Hub, p: Principal): Promise<PlanView[]> {
  const { organizationId } = p;
  if (p.kind !== "person" || p.token) return [];
  const [connections, rows, machines] = await Promise.all([
    hub.db
      .select({ connection: modelConnection, owner: user.name })
      .from(modelConnection)
      .leftJoin(user, eq(user.id, modelConnection.ownerUserId))
      .where(
        and(
          plans(organizationId),
          can(p, "manageConnections") ? undefined : eq(modelConnection.ownerUserId, p.userId),
        ),
      )
      .orderBy(asc(sql`lower(${modelConnection.name})`)),
    hub.db.select().from(machineSignIn).where(eq(machineSignIn.organizationId, organizationId)),
    hub.db
      .select({
        id: node.id,
        name: node.name,
        machine: node.machine,
        online: sql<boolean>`${node.lastSeenAt} > now() - make_interval(secs => ${ONLINE_SECONDS})`,
      })
      .from(node)
      .where(and(eq(node.organizationId, organizationId), ne(node.state, "removed")))
      .orderBy(asc(node.name)),
  ]);
  return connections
    .filter(({ connection: c }) => maySee(p, c))
    .map(({ connection: c, owner }) => {
      const yours = maySignIn(p, c);
      const at = new Map(rows.filter((r) => r.connectionId === c.id).map((r) => [r.nodeId, r]));
      return {
        id: c.id,
        name: c.name,
        tool: c.codingTool!,
        owner: c.ownerUserId ? { id: c.ownerUserId, name: owner ?? "Former member" } : null,
        yours,
        machines: machines.flatMap((m): MachineSignIn[] => {
          const s = at.get(m.id);
          if (!s && !(yours && has(m.machine, c.codingTool!))) return [];
          const over = !!s?.until && s.until.getTime() <= Date.now();
          return [
            {
              id: m.id,
              name: m.name,
              online: m.online,
              state: !s ? "none" : over ? "ended" : s.state,
              soon: !!s && !over && endsSoon(s),
              leaving: s?.leaving ?? false,
              account: (yours && s?.account) || null,
              until: s?.until?.toISOString() ?? null,
              problem: s?.problem ?? null,
              checkedAt: s?.checkedAt?.toISOString() ?? null,
            },
          ];
        }),
      };
    });
}
const has = (machine: NodeRow["machine"], tool: CodingTool) =>
  machine.harnesses.some((h) => h.id === tool);

/** The plan and machine of a terminal this person may open now. Asked again while it is open. */
export async function requireTerminal(
  tx: Executor,
  p: Principal,
  connectionId: string,
  nodeId: string,
) {
  const [found] = await tx
    .select({ connection: modelConnection, node })
    .from(modelConnection)
    .innerJoin(node, and(eq(node.id, nodeId), eq(node.organizationId, p.organizationId)))
    .where(and(plans(p.organizationId), eq(modelConnection.id, connectionId)));
  if (!found || found.node.state === "removed" || !maySignIn(p, found.connection))
    throw notFound("model connection");
  const { label } = codingTools[found.connection.codingTool!];
  if (!found.connection.enabled)
    throw new ShiftError("conflict", `Turn on ${found.connection.name} first.`);
  if (!has(found.node.machine, found.connection.codingTool!))
    throw new ShiftError("conflict", `${found.node.name} does not have ${label}.`);
  return found;
}
/** Says in the audit log who opened a terminal, and nothing of what happens in it. */
export const openTerminal = (hub: Hub, p: Principal, connectionId: string, nodeId: string) =>
  write(hub, p.organizationId, async (w) => {
    const now = await refresh(w.tx, p);
    const { connection, node: at } = await requireTerminal(w.tx, now, connectionId, nodeId);
    await w.audit(
      actor(now),
      "model_connection.sign_in",
      { kind: "model_connection", id: connection.id, name: connection.name },
      { machine: at.name },
    );
    return { tool: connection.codingTool!, name: connection.name };
  });

/** Ends a sign-in on one machine, or on all. The machine forgets it as soon as it hears of it. */
export const signOut = (hub: Hub, p: Principal, connectionId: string, nodeId?: string) =>
  write(hub, p.organizationId, async (w) => {
    const now = await refresh(w.tx, p);
    const [connection] = await w.tx
      .select()
      .from(modelConnection)
      .where(and(plans(w.organizationId), eq(modelConnection.id, connectionId)));
    if (!connection || !maySee(now, connection)) throw notFound("model connection");
    const machines = await signOutEverywhere(w, connectionId, nodeId);
    if (machines)
      await w.audit(
        actor(now),
        "model_connection.sign_out",
        { kind: "model_connection", id: connection.id, name: connection.name },
        { machines },
      );
  });
export async function signOutEverywhere(w: Write, connectionId: string, nodeId?: string) {
  const left = await w.tx
    .update(machineSignIn)
    .set({ leaving: true })
    .where(and(signInOf(w.organizationId, connectionId, nodeId), eq(machineSignIn.leaving, false)))
    .returning({ id: machineSignIn.nodeId });
  for (const { id } of left) await told(w, connectionId, id);
  return left.length;
}
