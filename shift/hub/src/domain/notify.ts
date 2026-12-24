import { CronExpressionParser } from "cron-parser";
import { and, eq, lte, sql } from "drizzle-orm";
import type { EventKind, Preferences, Seen } from "@lictory/shift-contracts/notifications";
import { notification } from "../db/schema.ts";
import { deliverNotice, recipient } from "../notify/channels.ts";
import { current, message, morning, resolved, type Over } from "../notify/events.ts";
import { PermanentError, type Effect } from "../worker/outbox.ts";
import { hubWasAway } from "./recovery.ts";
import { databaseNow, hash, logError, own, ShiftError, write, type Hub } from "./core.ts";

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
  const seen = new Set(row.seen.keys);
  const known = (a: { keys: string[] }) => a.keys.every((k) => seen.has(k));
  // What reads a webhook opens and closes each incident. People get one message when a whole rack goes.
  const together = (key: string) =>
    row.method === "webhook" ? key : key.slice(0, key.indexOf(":"));
  const early = await hubWasAway(hub);
  const { alerts: all, looked } = await current(hub, person, row);
  // Right after a restart no machine had the time to say that it is here.
  const alerts = all.filter((a) => !early || a.kind !== "machine" || known(a));
  const groups = Map.groupBy(
    alerts.filter((a) => !known(a)),
    (a) =>
      (a.incident && together(a.incident)) ??
      (a.kind === "failed" ? "failed:" + a.item.cause : a.keys[0]!),
  );
  const open: Seen["open"] = {};
  for (const { incident, item } of alerts)
    if (incident) open[incident] ??= { name: item.name, link: item.link };
  const over: Over[] = [];
  for (const [key, was] of Object.entries(row.seen.open)) {
    if (key in open) continue;
    const kind = key.slice(0, key.indexOf(":")) as EventKind;
    if (early && kind === "machine") open[key] = was;
    // No longer asked for, or no longer allowed, is not over.
    else if (looked.has(kind)) over.push({ key, ...was });
  }
  await write(hub, org, async (w) => {
    const [held] = await w.tx
      .update(notification)
      .set({
        runAt: sql`now()+interval '12 seconds'`,
        // Overlap slow commits. Active keys suppress duplicates across the overlap.
        since: new Date(Math.max(row.createdAt.getTime(), now.getTime() - 60000)),
        seen: { keys: alerts.flatMap((a) => a.keys), open },
        ...(report && { reportDay: clock.day }),
      })
      .where(and(where, eq(notification.runAt, row.runAt)))
      .returning({ id: notification.id });
    if (!held) return;
    for (const group of groups.values()) {
      const keys = group.flatMap((a) => a.keys).filter((k) => !seen.has(k));
      const since = row.since.toISOString();
      // An incident can come back. Everything else is told once.
      const again = group[0]!.incident ? now.toISOString() : null;
      const key = hash(JSON.stringify([id, keys.toSorted(), again]));
      await w.enqueue("notify", "notify:" + key, { id, keys, since });
    }
    for (const [key, ended] of Map.groupBy(over, (o) => together(o.key)))
      await w.enqueue("notify", `over:${id}:${key}:${now.toISOString()}`, { id, over: ended });
    if (report) await w.enqueue("notify", "report:" + id + ":" + clock.day, { id, day: clock.day });
  });
}

type Pending =
  | { id: string; day: string }
  | { id: string; keys: string[]; since: string }
  | { id: string; over: Over[] };
export async function notify(hub: Hub, effect: Effect) {
  const pending = effect.payload as Pending;
  const [row] = await hub.db
    .select()
    .from(notification)
    .where(own(notification, effect.organizationId, pending.id));
  if (!row) return;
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
  } else if ("over" in pending) notice = resolved(hub, pending.over);
  else {
    const since = new Date(pending.since);
    const { alerts, count } = await current(hub, person, { ...row, since });
    const keys = new Set(pending.keys);
    const stillOpen = alerts.filter((a) => a.keys.some((k) => keys.has(k)));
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
