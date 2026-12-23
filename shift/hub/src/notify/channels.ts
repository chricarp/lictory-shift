import { and, eq, inArray, or, isNull, exists, sql } from "drizzle-orm";
import { type Preferences, type Receiver, receiver } from "@lictory/shift-contracts/notifications";
import type { Executor } from "../db/client.ts";
import { user, member } from "../db/auth-schema.ts";
import { notification as channel, outbox, project } from "../db/schema.ts";
import {
  actor,
  loadPerson,
  can,
  refresh,
  requireCan,
  requireProject,
  readableProjects,
  type Principal,
  type Person,
} from "../domain/access.ts";
import { ShiftError, write, own, hash, newId, notFound, type Hub } from "../domain/core.ts";
import { requireSession } from "../domain/organizations.ts";
import { readSecret, deleteSecret, storeSecret } from "../domain/secrets.ts";
import { signOnProblem } from "../domain/settings.ts";
import { send, type Notice } from "./send.ts";

export type Channel = typeof channel.$inferSelect;
export const personal = (method: Channel["method"]) => method === "push" || method === "email";
// Shared destinations read organization projects, or just the one explicitly
// authorized at creation. They inherit no personal memberships or sign-in.
export async function recipient(hub: Hub, c: Channel): Promise<Person | null> {
  const { organizationId, userId } = c;
  if (c.runAt.getFullYear() === 9999) return null;
  if (!personal(c.method))
    return {
      kind: "person",
      organizationId,
      userId: "",
      name: "Shift",
      role: c.projectId ? "owner" : "admin",
      token: null,
    };
  if (!userId || (await signOnProblem(hub.db, organizationId, userId))) return null;
  return loadPerson(hub.db, organizationId, userId);
}

const visible = (db: Executor, p: Person) =>
  and(
    eq(channel.organizationId, p.organizationId),
    or(
      and(eq(channel.userId, p.userId), inArray(channel.method, ["push", "email"])),
      can(p, "manageOrganization")
        ? and(
            inArray(channel.method, ["slack", "teams", "webhook"]),
            or(
              isNull(channel.projectId),
              exists(
                db
                  .select({ id: project.id })
                  .from(project)
                  .where(and(readableProjects(p), eq(project.id, channel.projectId))),
              ),
            ),
          )
        : undefined,
    ),
  );
export async function listChannels(hub: Hub, p: Principal) {
  const rows = await hub.db
    .select({
      id: channel.id,
      method: channel.method,
      projectId: channel.projectId,
      preferences: channel.preferences,
      problem: channel.problem,
      deliveredAt: channel.deliveredAt,
      createdAt: channel.createdAt,
    })
    .from(channel)
    .where(visible(hub.db, requireSession(p)))
    .orderBy(channel.createdAt);
  const [active] = can(p, "manageOrganization")
    ? await hub.db
        .select({ id: channel.id })
        .from(channel)
        .where(
          and(
            eq(channel.organizationId, p.organizationId),
            sql`${channel.runAt} < '9999-01-01' and jsonb_array_length(${channel.preferences}->'kinds')>0`,
          ),
        )
        .limit(1)
    : [];
  return {
    channels: rows,
    ...(can(p, "manageOrganization") && { noAlerts: !active }),
    email: !!(hub.config.SHIFT_SMTP_FROM && hub.config.SHIFT_SMTP_URL),
  };
}
export function addChannel(hub: Hub, p: Principal, to: Receiver, preferences: Preferences) {
  return write(hub, p.organizationId, async (w) => {
    const person = requireSession(await refresh(w.tx, p));
    const { organizationId } = w;
    const projectId = "projectId" in to ? to.projectId : null;
    if ("url" in to) {
      requireCan(person, "manageOrganization");
      if (projectId) await requireProject(w.tx, person, projectId, "manageProject");
      preferences = { ...preferences, mine: false };
    }
    if (to.method === "email" && (!hub.config.SHIFT_SMTP_URL || !hub.config.SHIFT_SMTP_FROM))
      throw new ShiftError("invalid", "Set SHIFT_SMTP_URL and SHIFT_SMTP_FROM on the hub first.");
    const id = newId("nt");
    const secretId = await storeSecret(
      w.tx,
      hub.config,
      organizationId,
      "notification:" + id,
      JSON.stringify(to),
    );
    const fingerprint = hash(
      JSON.stringify([
        organizationId,
        to.method,
        to.method === "email" ? person.userId : to.method === "push" ? to.endpoint : to.url,
        projectId,
      ]),
    );
    const [saved] = await w.tx
      .insert(channel)
      .values({
        id,
        organizationId,
        projectId,
        method: to.method,
        userId: personal(to.method) ? person.userId : null,
        secretId,
        fingerprint,
        preferences,
      })
      .onConflictDoNothing()
      .returning({ id: channel.id });
    if (!saved)
      throw new ShiftError(
        "conflict",
        "This destination already receives notifications. Edit it or remove it first.",
      );
    await w.audit(
      actor(person),
      "notification.add",
      { kind: "notification", id, name: to.method },
      { projectId },
    );
    if (!personal(to.method)) await w.notify("settings", organizationId);
    return saved;
  });
}

export async function changeChannel(
  hub: Hub,
  p: Principal,
  id: string,
  update: Preferences | "remove" | "test",
) {
  const row = await write(hub, p.organizationId, async (w) => {
    const person = requireSession(await refresh(w.tx, p));
    const [row] = await w.tx
      .select()
      .from(channel)
      .where(and(visible(w.tx, person), eq(channel.id, id)))
      .for("update");
    if (!row) throw notFound("notification");
    if (update === "test") return row;
    if (update === "remove") {
      await w.tx.delete(channel).where(own(channel, w.organizationId, id));
      await deleteSecret(w.tx, w.organizationId, row.secretId);
      await w.tx.delete(outbox).where(givenUp(w.organizationId, id));
    } else {
      await w.tx
        .update(channel)
        .set({
          preferences: { ...update, mine: personal(row.method) && update.mine },
          runAt: new Date(),
        })
        .where(own(channel, w.organizationId, id));
    }
    await w.audit(
      actor(person),
      update === "remove" ? "notification.remove" : "notification.update",
      { kind: "notification", id, name: row.method },
      { projectId: row.projectId },
    );
    if (!personal(row.method)) await w.notify("settings", w.organizationId);
    return row;
  });
  if (update === "test") {
    if (!(await recipient(hub, row)))
      throw new ShiftError("invalid", "This destination is inactive. Sign in again or replace it.");
    await deliverNotice(hub, row, newId("test"), {
      kind: "test",
      title: "Test from Lictory Shift",
      link: new URL("/settings/notifications", hub.config.SHIFT_URL).href,
      items: [],
    });
  }
}

export async function deliverNotice(hub: Hub, row: Channel, key: string, notice: Notice) {
  const { organizationId: org, id } = row;
  const to = receiver.parse(
    JSON.parse(await readSecret(hub.db, hub.config, org, "notification:" + id, row.secretId)),
  );
  const [address] =
    to.method === "email" && row.userId
      ? await hub.db
          .select({ email: user.email })
          .from(user)
          .innerJoin(member, eq(member.userId, user.id))
          .where(
            and(
              eq(member.organizationId, org),
              eq(user.id, row.userId),
              eq(user.emailVerified, true),
            ),
          )
      : [];
  const sent = await send(hub, org, to, key, notice, address?.email).catch(
    async (error: ShiftError) => {
      await hub.db
        .update(channel)
        .set({ problem: error.message })
        .where(own(channel, org, id));
      throw error;
    },
  );
  if (!sent) {
    const problem = "Push subscription expired. Remove this device and add it again.";
    await hub.db
      .update(channel)
      .set({ problem, runAt: new Date("9999-12-31") })
      .where(own(channel, org, id));
    throw new ShiftError("invalid", problem);
  }
  await hub.db
    .update(channel)
    .set({ deliveredAt: new Date(), problem: null })
    .where(own(channel, org, id));
  if (!row.problem) return;
  // It works again. Nobody wants the old alerts, and what counts failures should stop.
  const lost = await hub.db.delete(outbox).where(givenUp(org, id)).returning({ id: outbox.id });
  // What of them still stands was never heard of. A scan under way would write down that it was.
  if (lost.length)
    await hub.db
      .update(channel)
      .set({ seen: { keys: [], open: {} }, runAt: new Date() })
      .where(own(channel, org, id));
}
const givenUp = (org: string, id: string) =>
  and(
    eq(outbox.organizationId, org),
    eq(outbox.kind, "notify"),
    eq(outbox.state, "failed"),
    sql`${outbox.payload}->>'id' = ${id}`,
  );
