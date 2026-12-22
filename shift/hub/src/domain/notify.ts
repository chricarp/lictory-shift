import { CronExpressionParser } from "cron-parser";
import { and, eq, lte, sql } from "drizzle-orm";
import type { Preferences } from "@lictory/shift-contracts/notifications";
import { notification } from "../db/schema.ts";
import { deliverNotice, personal, type Channel } from "../notify/channels.ts";
import { current, message, morning } from "../notify/events.ts";
import { PermanentError, type Effect } from "../worker/outbox.ts";
import { can, loadPerson } from "./access.ts";
import { databaseNow, hash, logError, own, ShiftError, write, type Hub } from "./core.ts";
import { signOnProblem } from "./settings.ts";

export function localTime(now: Date, { zone, quiet, report }: Preferences) {
  const clock = new Intl.DateTimeFormat("sv-SE", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  const [day, time] = clock.format(now).split(" ") as [string, string];
  const silent =
    !!quiet &&
    (quiet.start <= quiet.end
      ? time >= quiet.start && time < quiet.end
      : time >= quiet.start || time < quiet.end);
  return { silent, day, due: !!report && time >= report };
}

async function recipient(hub: Hub, c: Channel) {
  const p = await loadPerson(hub.db, c.organizationId, c.userId);
  if (
    !p ||
    (!personal(c.method) && !can(p, "manageOrganization")) ||
    (await signOnProblem(hub.db, c.organizationId, c.userId))
  )
    return null;
  return p;
}

// Scan only configured destinations. A fresh lease owns the cursor and the set of still-open
// incidents. Advancing either commits with the outbox entries, never before them.
export async function scanNotifications(hub: Hub) {
  const due = await hub.db
    .select({ id: notification.id, org: notification.organizationId })
    .from(notification)
    .where(lte(notification.runAt, sql`now()`))
    .orderBy(notification.runAt)
    .limit(200);
  for (let start = 0; start < due.length; start += 4) {
    await Promise.all(
      due
        .slice(start, start + 4)
        .map(({ id, org }) =>
          scan(hub, org, id).catch((error) => logError(error, { task: "notifications", id })),
        ),
    );
  }
}
async function scan(hub: Hub, org: string, id: string) {
  const where = own(notification, org, id);
  const [row] = await hub.db
    .update(notification)
    .set({ runAt: sql`date_trunc('milliseconds',now())+interval '2 minutes'` })
    .where(and(where, lte(notification.runAt, sql`now()`)))
    .returning();
  if (!row) return;
  const now = await databaseNow(hub.db);
  const clock = localTime(now, row.preferences);
  const person = await recipient(hub, row);
  if (!person || clock.silent) return;
  const created = localTime(new Date(row.createdAt.getTime() - 1), row.preferences);
  const report =
    clock.due && clock.day !== row.reportDay && (created.day !== clock.day || !created.due);
  const { alerts } = await current(hub, person, row);
  const seen = new Set(row.seen);
  const fresh = alerts.filter((a) => !seen.has(a.key));
  const groups = Map.groupBy(fresh, (a) =>
    a.kind === "failed" ? "failed:" + a.item.cause : a.key,
  );
  await write(hub, org, async (w) => {
    const [held] = await w.tx
      .update(notification)
      .set({
        runAt: sql`now()+interval '12 seconds'`,
        // Overlap slow commits. Active keys suppress duplicates across the overlap.
        since: new Date(Math.max(row.createdAt.getTime(), now.getTime() - 60000)),
        seen: alerts.map((a) => a.key),
        ...(report && { reportDay: clock.day }),
      })
      .where(and(where, eq(notification.runAt, row.runAt)))
      .returning({ id: notification.id });
    if (!held) return;
    for (const group of groups.values()) {
      const keys = group.map((a) => a.key);
      const repeat = ["connection", "machine", "delivery", "schedule"].includes(group[0]!.kind);
      const since = row.since.toISOString();
      const key = hash(JSON.stringify([id, keys.toSorted(), repeat ? now.toISOString() : null]));
      await w.enqueue("notify", "notify:" + key, { id, keys, since });
    }
    if (report) await w.enqueue("notify", "report:" + id + ":" + clock.day, { id, day: clock.day });
  });
}

type Pending = { id: string; day: string } | { id: string; keys: string[]; since: string };
export async function notify(hub: Hub, effect: Effect) {
  const pending = effect.payload as Pending;
  const [row] = await hub.db
    .select()
    .from(notification)
    .where(own(notification, effect.organizationId, pending.id));
  if (!row || row.runAt.getFullYear() === 9999) return;
  const person = await recipient(hub, row);
  if (!person) return;
  const now = await databaseNow(hub.db);
  const clock = localTime(now, row.preferences);
  if (clock.silent) {
    // A retry can land in quiet hours. Recheck it when the person is back.
    const [hour, minute] = row.preferences.quiet!.end.split(":");
    const resume = CronExpressionParser.parse(`${minute} ${hour} * * *`, {
      tz: row.preferences.zone,
      currentDate: now,
    })
      .next()
      .toDate();
    await write(hub, row.organizationId, (w) =>
      w.enqueue("notify", "after-quiet:" + effect.id, effect.payload, resume),
    );
    return;
  }
  let notice;
  if ("day" in pending) {
    if (!row.preferences.report || !clock.due || pending.day !== clock.day) return;
    const [hour, minute] = row.preferences.report.split(":");
    const cron = CronExpressionParser.parse(`${minute} ${hour} * * *`, {
      tz: row.preferences.zone,
      currentDate: now,
    });
    cron.prev();
    notice = await morning(hub, person, row, cron.prev().toDate());
  } else {
    const back = pending.keys
      .filter((k) => k.startsWith("connection:back:"))
      .map((k) => k.replace(":back:", ":"));
    const { alerts, count } = await current(hub, person, {
      ...row,
      seen: back,
      since: new Date(pending.since),
    });
    const keys = new Set(pending.keys);
    const stillOpen = alerts.filter((a) => keys.has(a.key));
    if (stillOpen.length) notice = message(hub, stillOpen, count);
  }
  if (!notice) return;
  try {
    await deliverNotice(hub, row, effect.key, notice);
  } catch (error) {
    if (error instanceof ShiftError && error.kind === "invalid")
      throw new PermanentError(error.message);
    throw error;
  }
}
