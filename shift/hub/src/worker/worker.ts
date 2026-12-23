import { notify } from "../domain/notify.ts";
import { databaseBack, logError, type Hub } from "../domain/core.ts";
import { keepPresence, recoverLost } from "../domain/recovery.ts";
import { hostEffects } from "../hosts/effects.ts";
import { lictoryServers } from "../lictory/effects.ts";
import { drainOutbox, type Effects } from "./outbox.ts";
import { passed } from "./health.ts";
import { periodic } from "./periodic.ts";

const effects: Effects = { notify, ...hostEffects };

/** Runs a task now, when woken, and at least every `everyMs`. A failure is logged and tried again. */
function repeat(name: string, everyMs: number, task: (again: () => void) => Promise<unknown>) {
  let stopped = false;
  let woken = false;
  let wake = () => {};
  const loop = (async () => {
    while (!stopped) {
      woken = false;
      let delay = everyMs;
      try {
        await task(() => {
          woken = true;
        });
        if (name === "presence" || name === "recover") databaseBack();
      } catch (error) {
        logError(error, { task: name }, true);
        delay = Math.max(delay, 5000);
      }
      if (!woken && !stopped)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delay);
          wake = () => (clearTimeout(timer), resolve());
        });
    }
  })();
  return { wake: () => ((woken = true), wake()), stop: () => ((stopped = true), wake(), loop) };
}

/** For a process that answers nodes. */
export async function startPresence(hub: Hub) {
  await keepPresence(hub);
  return repeat("presence", Math.min(5000, hub.config.SHIFT_LEASE_SECONDS * 100), () =>
    keepPresence(hub),
  ).stop;
}

/** Several workers may run at once: rows are leased and every task is safe to repeat. */
export function startWorker(hub: Hub) {
  const lictory = lictoryServers(hub);
  const links = repeat("lictory", 5000, lictory.run);
  const recovery = repeat("recover", 5000, async () => {
    await recoverLost(hub);
    await passed(hub);
  });
  const deliveries = deliveryPool(hub, effects);
  const others = periodic.map(({ name, everyMs, run }) => repeat(name, everyMs, () => run(hub)));
  const stopListening = hub.bus.subscribe((n) =>
    n.topic === "settings"
      ? links.wake()
      : n.topic === "sweep"
        ? recovery.wake()
        : n.topic === "outbox"
          ? deliveries.forEach((t) => t.wake())
          : undefined,
  );
  return async () => {
    stopListening();
    await Promise.all([links, recovery, ...deliveries, ...others].map((t) => t.stop()));
    await lictory.stop();
  };
}

// Each slot refills independently, and stops between deliveries even under sustained load.
export function deliveryPool(hub: Hub, handlers: Effects) {
  return Array.from({ length: 8 }, () =>
    repeat("outbox", 2000, async (again) => {
      if (await drainOutbox(hub, handlers, 1)) again();
    }),
  );
}
